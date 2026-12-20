const std = @import("std");
const color = @import("color.zig");
const training_limit = 65536;
const SampleCount = std.math.IntFittingRange(0, training_limit);

pub const Dither = enum(u2) {
    none,
    bayer,
    floyd,
};

pub const Palette = enum(u2) {
    auto,
    fixed,
    ramp,
};

// One byte indexes 256 entries, but the count needs nine bits.
pub const ColorCount = u9;
pub const color_limit = 1 << @bitSizeOf(u8);

pub const Options = struct {
    colors: ColorCount = 32,
    palette: Palette = .auto,
    dither: Dither = .none,
    alpha_min: u8 = 128,
};

const ColorAccumulator = struct {
    sum: [3]u32,
    count: u32,

    pub const init: ColorAccumulator = .{ .sum = @splat(0), .count = 0 };

    fn add(self: *ColorAccumulator, rgba_pixel: color.RGBA) void {
        self.sum = @as(@Vector(3, u32), self.sum) + @as(@Vector(3, u32), rgba_pixel.toChannels());
        self.count += 1;
    }
};

const Sample = struct {
    pixel: color.RGBA,
    value: color.Lab,
};

const Group = struct {
    samples: []Sample,
    axis: u2,
    pivot: f32,
    variance: f64,
    representative: color.RGBA,

    fn measure(samples: []Sample) Group {
        var sum: @Vector(3, f64) = @splat(0);
        var squares: @Vector(3, f64) = @splat(0);
        var mean: ColorAccumulator = .init;
        for (samples) |*sample| {
            const lab_color: @Vector(3, f64) = @floatCast(@as(color.Vector, sample.value));
            sum += lab_color;
            squares += lab_color * lab_color;
            mean.add(sample.pixel);
        }

        const values = sum / @as(@Vector(3, f64), @splat(@floatFromInt(samples.len)));
        const variance = squares - sum * values;
        const max_variance = @reduce(.Max, variance);
        const axis = std.simd.firstIndexOfValue(variance, max_variance).?;
        const pivots: [3]f64 = values;

        return .{
            .samples = samples,
            .axis = axis,
            .pivot = @floatCast(pivots[axis]),
            .variance = max_variance,
            .representative = color.RGBA.average(&mean.sum, mean.count),
        };
    }

    fn split(self: *Group) ?Group {
        var split_index: SampleCount = 0;
        for (self.samples, 0..) |*sample, i| {
            if (sample.value[self.axis] >= self.pivot) continue;
            std.mem.swap(Sample, &self.samples[split_index], &self.samples[i]);
            split_index += 1;
        }

        if (split_index == 0 or split_index == self.samples.len) {
            self.variance = 0;
            return null;
        }

        const upper = self.samples[split_index..];
        self.* = measure(self.samples[0..split_index]);
        return measure(upper);
    }
};

const Mapping = struct {
    key: u32,
    primary: u8,
    secondary: u8,
    coverage: u4,

    pub const init: Mapping = .{ .key = 0, .primary = 0, .secondary = 0, .coverage = 0 };

    fn index(self: Mapping, x: u2, y: u2) u8 {
        if (self.coverage == 0) return self.primary;
        const bayer: [16]u4 = .{ 0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5 };
        const position = (@as(u4, y) << 2) | x;
        return if (bayer[position] < self.coverage) self.secondary else self.primary;
    }
};

const palette_lanes = @min(color_limit, std.simd.suggestVectorLength(f32) orelse 1);
const Distances = @Vector(palette_lanes, f32);
const PaletteIndices = @Vector(palette_lanes, u32);

const Swatches = struct {
    colors: []color.RGBA,
    lanes: [3][color_limit]f32,
    count: ColorCount,

    fn init(colors: []color.RGBA) Swatches {
        return .{ .colors = colors, .lanes = @splat(@splat(std.math.inf(f32))), .count = 0 };
    }

    fn set(self: *Swatches, i: u8, rgba_pixel: color.RGBA) void {
        self.colors[i] = rgba_pixel;
        self.assign(i, &rgba_pixel.toLab());
    }

    fn assign(self: *Swatches, i: u8, lab_color: *const color.Lab) void {
        for (0..3) |k| self.lanes[k][i] = lab_color[k];
    }

    fn value(self: *const Swatches, i: u8) color.Lab {
        return .{ self.lanes[0][i], self.lanes[1][i], self.lanes[2][i] };
    }

    fn nearest(self: *const Swatches, lab_color: *const color.Lab) u8 {
        var best: Distances = @splat(std.math.inf(f32));
        const lane_ids = std.simd.iota(u32, palette_lanes);
        var ids = lane_ids;
        var i: ColorCount = 0;
        while (i < self.count) : (i += palette_lanes) {
            var distance: Distances = @splat(0);
            for (0..3) |k| {
                const delta = @as(Distances, self.lanes[k][i..][0..palette_lanes].*) - @as(Distances, @splat(lab_color[k]));
                distance += delta * delta;
            }
            const lanes = @as(PaletteIndices, @splat(@intCast(i))) + lane_ids;
            ids = @select(u32, distance < best, lanes, ids);
            best = @select(f32, distance < best, distance, best);
        }
        // Positive squared distances have the same order as their unsigned bit patterns.
        const ranks: PaletteIndices = @bitCast(best);
        const low: PaletteIndices = @splat(@reduce(.Min, ranks));
        return @intCast(@reduce(.Min, @select(u32, ranks == low, ids, @as(PaletteIndices, @splat(color_limit)))));
    }

    fn map(self: *const Swatches, rgba: color.RGBA, options: Options) Mapping {
        var sample = rgba.toLab();
        if (options.palette == .ramp) sample = .{ sample[0], 0, 0 };
        const base = self.nearest(&sample);
        var result: Mapping = .{ .key = @backingInt(rgba), .primary = base, .secondary = 0, .coverage = 0 };
        if (options.dither != .bayer) return result;

        // Only the threshold depends on position, so cache the colour pair.
        const primary = self.value(base);
        const residual: color.Lab = @as(color.Vector, sample) - @as(color.Vector, primary);
        const zero: Distances = @splat(0);
        const half: Distances = @splat(0.5);
        var best: f32 = 0;
        var fraction: f32 = 0;
        var i: ColorCount = 0;
        while (i < self.count) : (i += palette_lanes) {
            var norm = zero;
            var projection = zero;
            for (0..3) |channel| {
                const direction = @as(Distances, self.lanes[channel][i..][0..palette_lanes].*) - @as(Distances, @splat(primary[channel]));
                norm += direction * direction;
                projection += direction * @as(Distances, @splat(residual[channel]));
            }
            projection -= @as(Distances, @splat(0.125)) * norm;
            if (!@reduce(.Or, projection > zero)) continue;
            const scaled = projection / (@as(Distances, @splat(0.75)) * norm);
            const ratio = @select(f32, scaled < half, scaled, half);
            const gain = @select(f32, projection > zero, ratio * (projection + projection - ratio * @as(Distances, @splat(0.75)) * norm), zero);
            if (!@reduce(.Or, gain > @as(Distances, @splat(best)))) continue;
            const gains: [palette_lanes]f32 = gain;
            const fractions: [palette_lanes]f32 = ratio;
            for (gains, 0..) |candidate, lane| {
                if (candidate > best) {
                    best = candidate;
                    result.secondary = @intCast(i + lane);
                    fraction = fractions[lane];
                }
            }
        }
        // Bayer thresholds are centred between consecutive sixteenths.
        result.coverage = @ceil(fraction * 16 - 0.5);
        return result;
    }

    fn fit(self: *Swatches, pixels: []const color.RGBA, visible: usize, alpha_min: u8, cache: []Mapping, samples: []Sample) void {
        // Exclude transparent padding from the sampling interval.
        var phase: usize = 0;
        var index: SampleCount = 0;
        for (pixels) |rgba_pixel| {
            if (rgba_pixel.alpha < alpha_min) continue;
            phase += samples.len;
            if (phase < visible) continue;
            phase -= visible;
            samples[index] = .{ .pixel = rgba_pixel, .value = rgba_pixel.toLab() };
            samples[index].pixel.alpha = 255;
            index += 1;
        }
        var groups: [color_limit]Group = undefined;
        groups[0] = .measure(samples);
        self.count = 1;
        while (self.count < self.colors.len) {
            var largest: u8 = 0;
            for (groups[0..self.count], 0..) |*group, i| if (group.variance > groups[largest].variance) {
                largest = @intCast(i);
            };
            if (groups[largest].variance <= 0) break;
            groups[self.count] = groups[largest].split() orelse continue;
            self.count += 1;
        }
        for (groups[0..self.count], 0..) |*group, i| self.set(@intCast(i), group.representative);
        if (self.count < self.colors.len) return;
        // Lloyd refinement removes the bias from axis-aligned splits.
        const refinement_passes = 4;
        for (0..refinement_passes) |_| {
            var means: [color_limit]ColorAccumulator = @splat(.init);
            @memset(cache, .init);
            for (samples) |*sample| {
                const key = @backingInt(sample.pixel);
                const slot = color.cacheIndexHash(key);
                const entry = &cache[slot];
                if (entry.key != key) entry.* = .{ .key = key, .primary = self.nearest(&sample.value), .secondary = 0, .coverage = 0 };
                means[entry.primary].add(sample.pixel);
            }
            var moved = false;
            for (means[0..self.count], 0..) |*mean_color, i| {
                if (mean_color.count == 0) continue;
                const rgba_pixel = color.RGBA.average(&mean_color.sum, mean_color.count);
                if (@backingInt(rgba_pixel) == @backingInt(self.colors[i])) continue;
                self.set(@intCast(i), rgba_pixel);
                moved = true;
            }
            if (!moved) break;
        }
    }
};

fn diffuse(target: *color.Lab, residual: color.Vector, weight: f32) void {
    target.* = @as(color.Vector, target.*) + residual * @as(color.Vector, @splat(weight));
}

pub const Workspace = struct {
    indices: std.ArrayList(u8),
    guide_rows: std.ArrayList(color.Channels),
    cache: []Mapping,
    samples: std.ArrayList(Sample),
    errors: std.ArrayList(color.Lab),

    pub const init: Workspace = .{ .indices = .empty, .guide_rows = .empty, .cache = &.{}, .samples = .empty, .errors = .empty };

    pub fn indexBuffer(self: *Workspace, allocator: std.mem.Allocator, count: usize) ![]u8 {
        self.indices.clearRetainingCapacity();
        try self.indices.ensureTotalCapacityPrecise(allocator, count);
        return self.indices.addManyAsSliceAssumeCapacity(count);
    }

    fn prepare(self: *Workspace, allocator: std.mem.Allocator, options: Options, width: usize, visible: usize) !void {
        if (self.cache.len == 0 and (options.palette == .auto or options.dither != .floyd)) {
            self.cache = try allocator.alloc(Mapping, color.cache_length);
        }
        if (options.palette == .auto) {
            const sample_count = @min(visible, training_limit);
            self.samples.clearRetainingCapacity();
            try self.samples.ensureTotalCapacityPrecise(allocator, sample_count);
            _ = self.samples.addManyAsSliceAssumeCapacity(sample_count);
        }
        if (options.dither == .floyd) {
            try self.errors.resize(allocator, 2 * (width + 2));
            @memset(self.errors.items[0 .. width + 2], @splat(0));
        }
    }

    pub fn deinit(self: *Workspace, allocator: std.mem.Allocator) void {
        self.indices.deinit(allocator);
        self.guide_rows.deinit(allocator);
        allocator.free(self.cache);
        self.samples.deinit(allocator);
        self.errors.deinit(allocator);
        self.* = undefined;
    }
};

pub const Output = struct {
    rgba: ?[]color.RGBA,
    indices: ?[]u8,

    pub const empty: Output = .{ .indices = null, .rgba = null };
};

pub fn render(allocator: std.mem.Allocator, workspace: *Workspace, pixels: []const color.RGBA, width: usize, options: Options, table: []color.RGBA, output: *const Output) !ColorCount {
    if (width == 0 or pixels.len == 0 or pixels.len % width != 0 or options.colors < 2 or options.colors > color_limit or table.len == 0) return error.InvalidGrid;
    var rgba_output: []color.RGBA = &.{};
    var indices: []u8 = &.{};
    if (output.rgba) |buffer| {
        if (buffer.len != pixels.len) return error.InvalidGrid;
        rgba_output = buffer;
    }
    if (output.indices) |buffer| {
        if (buffer.len != pixels.len) return error.InvalidGrid;
        indices = buffer;
    }
    var visible: usize = 0;
    for (pixels) |rgba| visible += @intFromBool(rgba.alpha >= options.alpha_min);
    const first: ColorCount = @intFromBool(visible != pixels.len);
    if (visible == 0) {
        table[0] = .transparent;
        @memset(rgba_output, .transparent);
        @memset(indices, 0);
        return 1;
    }
    // Reserve index zero for transparency in both PNG and GIF.
    const color_count = if (options.palette == .auto) @min(color_limit - first, options.colors) else options.colors;
    if (first + color_count > @min(table.len, color_limit)) return error.InvalidGrid;
    try workspace.prepare(allocator, options, width, visible);
    if (first != 0) {
        if (options.palette != .auto) @memmove(table[1..][0..color_count], table[0..color_count]);
        table[0] = .transparent;
    }

    var palette: Swatches = .init(table[first..][0..color_count]);
    if (options.palette == .auto) {
        palette.fit(pixels, visible, options.alpha_min, workspace.cache, workspace.samples.items);
    } else {
        palette.count = color_count;
        for (palette.colors, 0..) |entry, i| {
            const target: color.Lab = if (options.palette == .ramp)
                .{ @as(f32, @floatFromInt(i)) / @as(f32, @floatFromInt(color_count - 1)), 0, 0 }
            else
                entry.toLab();
            palette.assign(@intCast(i), &target);
        }
    }

    if (indices.len == 0) {
        if (rgba_output.len == 0) return first + palette.count;
        indices = try workspace.indexBuffer(allocator, pixels.len);
    }
    if (options.dither == .floyd) {
        diffuseRows(pixels, width, options, &palette, first, workspace.errors.items, indices);
    } else {
        @memset(workspace.cache, .init);
        for (0..pixels.len / width) |y| {
            const row_start = y * width;
            for (pixels[row_start..][0..width], 0..) |rgba, x| {
                const i = row_start + x;
                var id: u8 = 0;
                if (rgba.alpha >= options.alpha_min) {
                    var opaque_pixel = rgba;
                    opaque_pixel.alpha = 255;
                    const key = @backingInt(opaque_pixel);
                    const slot = color.cacheIndexHash(key);
                    const entry = &workspace.cache[slot];
                    if (entry.key != key) entry.* = palette.map(opaque_pixel, options);
                    id = @intCast(first + entry.index(@truncate(x), @truncate(y)));
                }
                indices[i] = id;
            }
        }
    }

    // Defer expansion because the RGBA output may alias the input.
    for (rgba_output, 0..) |*dest, i| {
        dest.* = table[indices[i]];
    }
    return first + palette.count;
}

fn diffuseRows(pixels: []const color.RGBA, width: usize, options: Options, palette: *const Swatches, first: ColorCount, errors: []color.Lab, indices: []u8) void {
    const stride = width + 2;
    for (0..pixels.len / width) |y| {
        const parity = y & 0b1;
        const current = errors[parity * stride ..][0..stride];
        const next = errors[(parity ^ 0b1) * stride ..][0..stride];
        const ahead = (parity ^ 0b1) * 2;
        const behind = parity * 2;
        @memset(next, @splat(0));
        for (0..width) |offset| {
            const x = if (parity == 0) offset else width - 1 - offset;
            const i = y * width + x;
            if (pixels[i].alpha < options.alpha_min) {
                indices[i] = 0;
                continue;
            }
            var value: color.Vector = pixels[i].toLab();
            if (options.palette == .ramp) value = .{ value[0], 0, 0 };
            value += @as(color.Vector, current[x + 1]);
            const adjusted: color.Lab = value;
            const choice = palette.nearest(&adjusted);
            indices[i] = @intCast(first + choice);
            // Limit errors a fixed palette cannot reproduce.
            const raw = value - @as(color.Vector, palette.value(choice));
            const residual = if (options.palette != .fixed) raw else color.clampFinite(raw, @splat(-0.1), @splat(0.1));
            diffuse(&current[x + ahead], residual, 7.0 / 16.0);
            diffuse(&next[x + behind], residual, 3.0 / 16.0);
            diffuse(&next[x + 1], residual, 5.0 / 16.0);
            diffuse(&next[x + ahead], residual, 1.0 / 16.0);
        }
    }
}

test "equal variances select the first matching split axis" {
    var samples: [2]Sample = .{
        .{ .pixel = .transparent, .value = .{ 0, 0, 0 } },
        .{ .pixel = .transparent, .value = .{ 0, 1, 1 } },
    };
    try std.testing.expectEqual(1, Group.measure(&samples).axis);
    samples[1].value[0] = 1;
    try std.testing.expectEqual(0, Group.measure(&samples).axis);
}

test "palette count includes the transparent entry and can reach 256" {
    var workspace: Workspace = .init;
    defer workspace.deinit(std.testing.allocator);
    var table: [color_limit]color.RGBA = undefined;
    for (table[0..255], 0..) |*entry, i| entry.* = .fromChannels(@splat(@intCast(i)), 255);
    const pixels: [2]color.RGBA = .{ .transparent, table[254] };
    var ids: [2]u8 = undefined;
    const count = try render(std.testing.allocator, &workspace, &pixels, 2, .{ .palette = .fixed, .colors = 255 }, &table, &.{ .indices = &ids, .rgba = null });
    try std.testing.expectEqual(@as(ColorCount, 256), count);
    try std.testing.expectEqualSlices(u8, &.{ 0, 255 }, &ids);
    try std.testing.expectEqual(0, workspace.indices.capacity);
}

test "exact colours and the transparent entry round trip through indexed pixels" {
    var workspace: Workspace = .init;
    defer workspace.deinit(std.testing.allocator);
    for ([_]Dither{ .none, .floyd, .bayer }) |mode| {
        var rgba: [6]color.RGBA = @bitCast([_]u32{ 0x00112233, 0xff112233, 0xff0000ff, 0xff112233, 0xff0000ff, 0x00000000 });
        var table: [color_limit]color.RGBA = undefined;
        var ids: [6]u8 = undefined;
        const palette_count = try render(std.testing.allocator, &workspace, &rgba, 3, .{ .colors = 2, .dither = mode }, &table, &.{ .rgba = &rgba, .indices = &ids });
        try std.testing.expectEqual(3, palette_count);
        try std.testing.expectEqual(color.RGBA.transparent, table[0]);
        for (rgba, ids, 0..) |rgba_pixel, id, i| {
            try std.testing.expectEqual(rgba_pixel, table[id]);
            try std.testing.expectEqual(([_]u32{ 0, 0xff112233, 0xff0000ff, 0xff112233, 0xff0000ff, 0 })[i], @backingInt(rgba_pixel));
        }
    }
}

test "one colour and fully transparent input work with any colour budget" {
    var workspace: Workspace = .init;
    defer workspace.deinit(std.testing.allocator);
    var table: [color_limit]color.RGBA = undefined;
    var pixels: [9]color.RGBA = @splat(@fromBackingInt(0xff336699));
    try std.testing.expectEqual(1, try render(std.testing.allocator, &workspace, &pixels, 3, .{}, &table, &.{ .rgba = &pixels, .indices = null }));
    @memset(&pixels, .transparent);
    try std.testing.expectEqual(1, try render(std.testing.allocator, &workspace, &pixels, 3, .{}, &table, &.{ .rgba = &pixels, .indices = null }));
    try std.testing.expectEqual(color.RGBA.transparent, table[0]);
}

test "Bayer caches colour pairs without freezing their spatial pattern" {
    var workspace: Workspace = .init;
    defer workspace.deinit(std.testing.allocator);
    var pixels: [16]color.RGBA = @splat(@fromBackingInt(0xff808080));
    var indices: [16]u8 = undefined;
    var table: [color_limit]color.RGBA = undefined;
    for (table[0..4], 0..) |*entry, i| entry.* = .fromChannels(@splat(@intCast(i * 85)), 255);
    _ = try render(std.testing.allocator, &workspace, &pixels, 4, .{ .colors = 4, .palette = .ramp, .dither = .bayer }, &table, &.{ .rgba = &pixels, .indices = &indices });
    try std.testing.expectEqualSlices(u8, &.{ 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 2, 2, 2, 2, 2 }, &indices);
}

test "different colours sharing a cache slot round trip exactly" {
    var workspace: Workspace = .init;
    defer workspace.deinit(std.testing.allocator);
    const light = 0xffe3fb89;
    const dark = 0xff04432b;
    try std.testing.expectEqual(color.cacheIndexHash(light), color.cacheIndexHash(dark));
    const input: [4]color.RGBA = @bitCast([_]u32{ light, dark, light, dark });
    var pixels = input;
    var table: [color_limit]color.RGBA = undefined;
    _ = try render(std.testing.allocator, &workspace, &pixels, 2, .{ .colors = 2 }, &table, &.{ .rgba = &pixels, .indices = null });
    try std.testing.expectEqualSlices(color.RGBA, &input, &pixels);
}

test "one workspace handles palette changes and odd-width Bayer rows without reallocating" {
    var tracker: std.testing.FailingAllocator = .init(std.testing.allocator, .{});
    const allocator = tracker.allocator();
    var workspace: Workspace = .init;
    defer workspace.deinit(allocator);

    const pixels: [25]color.RGBA = @splat(@fromBackingInt(0xff808080));
    var table: [color_limit]color.RGBA = undefined;
    var ids: [25]u8 = undefined;
    const output: Output = .{ .rgba = null, .indices = &ids };
    const auto: Options = .{ .dither = .floyd };
    _ = try render(allocator, &workspace, &pixels, 5, auto, &table, &output);
    const allocations = tracker.allocations;
    for (table[0..4], 0..) |*entry, i| entry.* = .fromChannels(@splat(@intCast(i * 85)), 255);
    _ = try render(allocator, &workspace, &pixels, 5, .{ .colors = 4, .palette = .ramp, .dither = .bayer }, &table, &output);
    for (ids, 0..) |id, i| {
        const x = (i % 5) % 4;
        const y = (i / 5) % 4;
        const expected: u8 = if (x == y and (x == 0 or x == 2)) 1 else 2;
        try std.testing.expectEqual(expected, id);
    }
    _ = try render(allocator, &workspace, &pixels, 5, auto, &table, &output);
    try std.testing.expectEqualSlices(u8, &@as([25]u8, @splat(0)), &ids);
    try std.testing.expectEqual(allocations, tracker.allocations);
}

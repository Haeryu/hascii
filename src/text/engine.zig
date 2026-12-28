const std = @import("std");
const Scratch = @import("../Scratch.zig");
const colors = @import("../color.zig");

// Glyph IDs are zero-based, so the count can exceed the largest ID by one.
pub const GlyphIndex = u16;
pub const glyph_capacity = std.math.maxInt(GlyphIndex) + 1;
const GlyphCount = std.math.IntFittingRange(0, glyph_capacity);

pub const Input = extern struct {
    codepoint: u32,
    advance: u32,
    alpha: [128]u8,
};

pub const Cell = extern struct {
    codepoint: u32,
    advance: u32,
    foreground: u32,
    background: u32,
    index: GlyphIndex,
    opacity: u8 = 255,
    reserved: u8 = 0,
};

const white: colors.Channels = @splat(1);
const black: colors.Channels = @splat(0);

fn packRGB(color: colors.ChannelVector) u32 {
    const bytes: @Vector(4, u8) = @round(color * @as(colors.ChannelVector, @splat(255)));
    return colors.RGBA.fromChannels(.{ bytes[0], bytes[1], bytes[2] }, 255).toHex();
}

const Glyph = extern struct {
    alpha: [32]f32,
    mean: f32,
    variance: f32,
    advance: u32,
    codepoint: u32,

    fn init(input: *const Input, batch: *Batch, lane: std.simd.VectorIndex(Ranks)) Glyph {
        var alpha: [32]f32 = undefined;
        var sum: f32 = 0;
        var squares: f32 = 0;
        var sharp: f32 = 0;
        for (&alpha, 0..) |*opacity, i| {
            const at = (i / 4) * 16 + (i % 4) * 2;
            var total: f32 = 0;
            for ([4]u4{ 0, 1, 8, 9 }) |offset| {
                const value = @as(f32, @floatFromInt(input.alpha[at + offset])) / 255;
                total += value;
                sharp += value * value;
            }
            opacity.* = total * 0.25;
            sum += opacity.*;
            squares += opacity.* * opacity.*;
        }
        // Keep a penalty for detail lost when resampling glyphs.
        const energy = (squares + 0.10 * (sharp * 0.25 - squares)) / 32;
        const mean = sum / 32;
        // Penalize unresolved stippling to avoid artificially high foreground contrast.
        const variance = @max(0, energy - mean * mean);
        const uncertainty = @max(0, mean * (1 - mean) - 1.25 * variance);
        var coarse_energy: f32 = 0;
        for (&batch.shape, 0..) |*samples, i| {
            const at = (i >> 1) * 8 + (i & 0b1) * 2;
            const coverage = alpha[at..];
            const value = (coverage[0] + coverage[1] + coverage[4] + coverage[5]) * 0.25;
            samples[lane] = value;
            coarse_energy += value * value;
        }
        const norm = 0.75 * coarse_energy + 2 * energy - 8 * mean * mean;
        batch.inverse_length[lane] = 1 / @sqrt(@max(0.0001, norm));
        return .{
            .codepoint = input.codepoint,
            .advance = input.advance,
            .alpha = alpha,
            .mean = mean,
            .variance = variance + 0.43 * uncertainty,
        };
    }
};

const glyph_lanes = std.simd.suggestVectorLength(f32) orelse 1;
const Ranks = @Vector(glyph_lanes, f32);
const Batch = struct {
    shape: [8][glyph_lanes]f32,
    inverse_length: [glyph_lanes]f32,
};

// WGSL reads the same four-word group layout.
const Group = extern struct {
    width: u32,
    start: u32,
    count: u32,
    first_batch: u32,
};

pub const Atlas = struct {
    glyphs: []Glyph,
    groups: []Group,
    batches: []Batch,
    prefixes: Scratch,
    path: Scratch,

    // Preserve glyph order because the renderer indexes the original font atlas.
    pub fn init(allocator: std.mem.Allocator, inputs: []const Input) !Atlas {
        if (inputs.len == 0) return error.EmptyFont;
        if (inputs.len > glyph_capacity) return error.TooManyGlyphs;
        var group_count: GlyphCount = 0;
        var batch_count: GlyphCount = 0;
        var i: GlyphCount = 0;
        while (i < inputs.len) {
            const advance = inputs[i].advance;
            if (advance == 0) return error.InvalidAdvance;
            const start = i;
            while (i < inputs.len and inputs[i].advance == advance) i += 1;
            group_count += 1;
            batch_count += (i - start + glyph_lanes - 1) / glyph_lanes;
        }

        const glyphs = try allocator.alloc(Glyph, inputs.len);
        errdefer allocator.free(glyphs);
        const groups = try allocator.alloc(Group, group_count);
        errdefer allocator.free(groups);
        const batches = try allocator.alloc(Batch, batch_count);
        errdefer allocator.free(batches);
        i = 0;
        var next: GlyphCount = 0;
        for (groups) |*group| {
            const start = i;
            const width = inputs[i].advance;
            while (i < inputs.len and inputs[i].advance == width) i += 1;
            const end = next + (i - start + glyph_lanes - 1) / glyph_lanes;
            for (batches[next..end], 0..) |*batch, j| {
                const pos = start + glyph_lanes * j;
                batch.* = std.mem.zeroes(Batch);
                for (pos..@min(pos + glyph_lanes, i)) |id| glyphs[id] = .init(&inputs[id], batch, @intCast(id - pos));
            }
            group.* = .{ .width = width, .start = @intCast(start), .count = @intCast(i - start), .first_batch = @intCast(next) };
            next = end;
        }
        return .{ .glyphs = glyphs, .groups = groups, .batches = batches, .prefixes = .empty, .path = .empty };
    }

    // Only multiples of the advance GCD are reachable.
    pub fn step(self: *const Atlas) u32 {
        var unit: u32 = self.groups[0].width;
        for (self.groups[1..]) |*group| unit = std.math.gcd(unit, group.width);
        return unit;
    }

    pub fn fitWidth(self: *Atlas, allocator: std.mem.Allocator, budget: u32) !u32 {
        if (self.groups.len == 1) return budget - budget % self.groups[0].width;
        const reachable = try self.path.get(allocator, bool, try std.math.add(usize, budget, 1));
        @memset(reachable, false);
        reachable[0] = true;
        var best: u32 = 0;
        for (0..reachable.len) |x| {
            if (!reachable[x]) continue;
            best = @intCast(x);
            for (self.groups) |*group| {
                if (group.width <= budget - x) reachable[x + group.width] = true;
            }
        }
        return best;
    }

    pub fn releaseScratch(self: *Atlas, allocator: std.mem.Allocator) void {
        self.prefixes.deinit(allocator);
        self.path.deinit(allocator);
        self.prefixes = .empty;
        self.path = .empty;
    }

    pub fn deinit(self: *Atlas, allocator: std.mem.Allocator) void {
        self.releaseScratch(allocator);
        allocator.free(self.batches);
        allocator.free(self.groups);
        allocator.free(self.glyphs);
    }
};

// The fourth lane holds squared energy, so different glyph widths use comparable costs.
fn buildPrefix(prefix: []colors.Channels, pixels: []const u32, width: usize) void {
    for (0..8) |band| {
        var total: colors.ChannelVector = black;
        const begin = band * (width + 1);
        prefix[begin] = total;
        for (0..width) |x| {
            for (0..2) |dy| {
                const pixel_index = (2 * band + dy) * width + x;
                const pixel = colors.RGBA.fromHex(pixels[pixel_index]);
                const bytes: @Vector(4, i32) = .{ pixel.red, pixel.green, pixel.blue, 0 };
                var color = @as(colors.ChannelVector, @floatFromInt(bytes)) / @as(colors.ChannelVector, @splat(255));
                color[3] = @reduce(.Add, color * color * colors.distance_weights);
                total += color;
            }
            prefix[begin + x + 1] = total;
        }
    }
}

const Target = struct {
    values: [32]colors.Channels,
    coarse: [8]f32,
    mean: colors.Channels,

    fn init(prefix: []const colors.Channels, stride: usize, width: u32) Target {
        const scale: colors.ChannelVector = @splat(2 / @as(f32, @floatFromInt(width)));
        var values: [32]colors.Channels = undefined;
        var total: colors.ChannelVector = black;
        for (0..8) |row| {
            const strip = prefix[row * stride ..];
            var previous: colors.ChannelVector = strip[0];
            for (1..5) |k| {
                const quarter = k * @as(usize, width);
                const left = quarter / 4;
                const fraction: colors.ChannelVector = @splat(@as(f32, @floatFromInt(quarter % 4)) * 0.25);
                const edge: colors.ChannelVector = strip[left];
                const boundary = if (k == 4) edge else edge + fraction * (strip[left + 1] - edge);
                const value = (boundary - previous) * scale;
                values[row * 4 + k - 1] = value;
                total += value;
                previous = boundary;
            }
        }
        const mean = total * @as(colors.ChannelVector, @splat(1.0 / 32.0));
        var coarse: [8]f32 = undefined;
        for (&coarse, 0..) |*projection, i| {
            const j = (i >> 1) * 8 + (i & 0b1) * 2;
            const average = (@as(colors.ChannelVector, values[j]) + values[j + 1] + values[j + 4] + values[j + 5]) * @as(colors.ChannelVector, @splat(0.25));
            projection.* = @reduce(.Add, (average - mean) * colors.distance_weights);
        }
        return .{ .values = values, .coarse = coarse, .mean = mean };
    }
};

const Edge = struct {
    cost: f32,
    index: GlyphIndex,
    foreground: u32,
    background: u32,
};

comptime {
    std.debug.assert(@sizeOf(Glyph) == 144);
    std.debug.assert(@sizeOf(Group) == 16);
    std.debug.assert(@sizeOf(Cell) == 20);
    std.debug.assert(@offsetOf(Cell, "opacity") == 18);
    std.debug.assert(@sizeOf(Input) == 136);
}

const shortlist = 8;

fn choose(atlas: *const Atlas, group: *const Group, target: *const Target) Edge {
    var scores: [shortlist]f32 = @splat(-std.math.inf(f32));
    var ids: [shortlist]GlyphIndex = undefined;
    var count: u4 = 0;
    const batches = atlas.batches[group.first_batch..][0 .. (group.count + glyph_lanes - 1) / glyph_lanes];
    for (batches, 0..) |*batch, batch_index| {
        var dot: Ranks = @splat(0);
        for (0..8) |j| dot += @as(Ranks, @splat(target.coarse[j])) * @as(Ranks, batch.shape[j]);
        const rank = @abs(dot) * @as(Ranks, batch.inverse_length);
        if (!@reduce(.Or, rank > @as(Ranks, @splat(scores[shortlist - 1])))) continue;
        const lanes: [glyph_lanes]f32 = rank;
        for (lanes, 0..) |score, lane| {
            const index = batch_index * glyph_lanes + lane;
            if (index >= group.count or score <= scores[shortlist - 1]) continue;
            var at = @min(count, shortlist - 1);
            while (at > 0 and scores[at - 1] < score) : (at -= 1) {
                scores[at] = scores[at - 1];
                ids[at] = ids[at - 1];
            }
            scores[at] = score;
            ids[at] = @intCast(group.start + index);
            count = @min(shortlist, count + 1);
        }
    }

    const mean: colors.ChannelVector = target.mean;
    const variance = mean[3] - @reduce(.Add, mean * mean * colors.distance_weights);
    var best: Edge = undefined;
    best.cost = std.math.inf(f32);
    for (ids[0..count]) |id| {
        const glyph = &atlas.glyphs[id];
        var cross: colors.ChannelVector = black;
        for (glyph.alpha, &target.values) |opacity, *color| cross += @as(colors.ChannelVector, @splat(opacity)) * color.*;
        cross *= @as(colors.ChannelVector, @splat(1.0 / 32.0));
        const mass: colors.ChannelVector = @splat(glyph.mean);
        const power: colors.ChannelVector = @splat(if (glyph.variance > 0.00001) glyph.variance else 0.00001);
        const covariance = cross - mass * mean;
        const slope = covariance / power;
        const bg = colors.clampFinite(mean - mass * slope, black, white);
        const fg = colors.clampFinite(mean + (white - mass) * slope, black, white);
        const detail = fg - bg;
        const bias = bg + mass * detail - mean;
        const gain = detail * (covariance + covariance - power * detail) - bias * bias;
        const cost = variance - @reduce(.Add, gain * colors.distance_weights);
        if (cost < best.cost) {
            best = .{ .cost = cost, .index = id, .foreground = packRGB(fg), .background = packRGB(bg) };
        }
    }
    best.cost = (if (best.cost > 0) best.cost else 0) * @as(f32, @floatFromInt(group.width));
    return best;
}

// A per-glyph fee would favour wide ligatures even in flat areas.
fn solveRow(atlas: *const Atlas, prefix: []const colors.Channels, path: []Edge, out: []Cell) !usize {
    const width = path.len - 1;
    for (path) |*entry| entry.cost = std.math.inf(f32);
    path[0].cost = 0;
    // Very narrow accents can otherwise act as single-pixel strips.
    const narrow_advance_cost = 0.001;
    var min_span: u3 = 0;
    for (atlas.groups) |*group| min_span = @max(min_span, @min(6, group.width / 2));
    const step = atlas.step();
    var x: usize = 0;
    while (x < width) : (x += step) {
        if (!std.math.isFinite(path[x].cost)) continue;
        for (atlas.groups) |*group| {
            const end = x + group.width;
            if (end > width) continue;
            const penalty: f32 = narrow_advance_cost * @as(f32, @floatFromInt(min_span -| group.width));
            const base = path[x].cost + penalty;
            if (base >= path[end].cost) continue;
            const match = choose(atlas, group, &Target.init(prefix[x..], width + 1, group.width));
            if (base + match.cost < path[end].cost) {
                path[end] = match;
                path[end].cost += base;
            }
        }
    }
    if (!std.math.isFinite(path[width].cost)) return error.UnreachableWidth;
    x = width;
    var cell_count: usize = 0;
    while (x > 0) {
        if (cell_count >= out.len) return error.OutputTooSmall;
        const edge = &path[x];
        const glyph = &atlas.glyphs[edge.index];
        out[cell_count] = .{ .codepoint = glyph.codepoint, .advance = glyph.advance, .index = edge.index, .foreground = edge.foreground, .background = edge.background };
        x -= glyph.advance;
        cell_count += 1;
    }
    std.mem.reverse(Cell, out[0..cell_count]);
    return cell_count;
}

pub fn render(allocator: std.mem.Allocator, atlas: *Atlas, pixels: []const u32, width: usize, out: []Cell) !usize {
    if (width == 0 or width > pixels.len / 16 or pixels.len % (width * 16) != 0) return error.BadSize;
    const prefix = try atlas.prefixes.get(allocator, colors.Channels, (width + 1) * 8);
    const path = try atlas.path.get(allocator, Edge, width + 1);
    var written: usize = 0;
    for (0..pixels.len / (16 * width)) |row| {
        const offset = row * 16 * width;
        buildPrefix(prefix, pixels[offset..], width);
        written += try solveRow(atlas, prefix, path, out[written..]);
    }
    return written;
}

test "nonuniform advances reconstruct a row that a greedy choice cannot finish" {
    const inputs: [2]Input = .{
        .{ .codepoint = 'W', .advance = 5, .alpha = @splat(0) },
        .{ .codepoint = 'i', .advance = 3, .alpha = @splat(0) },
    };
    var atlas = try Atlas.init(std.testing.allocator, &inputs);
    defer atlas.deinit(std.testing.allocator);
    try std.testing.expectEqual(6, try atlas.fitWidth(std.testing.allocator, 7));
    const pixels: [9 * 16]u32 = @splat(0xabcdef);
    var cells: [4]Cell = undefined;
    try std.testing.expectEqual(3, try render(std.testing.allocator, &atlas, &pixels, 9, &cells));
    for (cells[0..3]) |*cell| {
        try std.testing.expectEqual(@as(u32, 'i'), cell.codepoint);
        try std.testing.expectEqual(@as(u32, 0xabcdef), cell.background);
    }
    try std.testing.expectError(error.UnreachableWidth, render(std.testing.allocator, &atlas, pixels[0 .. 7 * 16], 7, &cells));
    try std.testing.expectError(error.BadSize, render(std.testing.allocator, &atlas, &pixels, std.math.maxInt(usize), &cells));
}

test "the last partial SIMD batch participates in the search" {
    var inputs: [19]Input = @splat(.{ .codepoint = ' ', .advance = 8, .alpha = @splat(0) });
    inputs[18].codepoint = 'Z';
    var pixels: [128]u32 = undefined;
    for (&pixels, 0..) |*pixel, i| {
        pixel.* = if (i < 64) 0xff0000 else 0x004c00;
        inputs[18].alpha[i] = if (i < 64) 0 else 255;
    }
    var atlas = try Atlas.init(std.testing.allocator, &inputs);
    defer atlas.deinit(std.testing.allocator);
    var cells: [1]Cell = undefined;
    _ = try render(std.testing.allocator, &atlas, &pixels, 8, &cells);
    try std.testing.expectEqual(@as(u32, 'Z'), cells[0].codepoint);
    try std.testing.expectEqual(@as(u32, 0xff0000), cells[0].background);
    try std.testing.expectEqual(@as(u32, 0x004c00), cells[0].foreground);
}
test "colour does not pay a fee for using two better-fitting narrow letters" {
    const inputs: [2]Input = .{
        .{ .codepoint = 'i', .advance = 1, .alpha = @splat(0) },
        .{ .codepoint = 'W', .advance = 2, .alpha = @splat(0) },
    };
    var atlas = try Atlas.init(std.testing.allocator, &inputs);
    defer atlas.deinit(std.testing.allocator);
    var pixels: [32]u32 = undefined;
    for (&pixels, 0..) |*pixel, i| pixel.* = if (i & 0b1 == 0) 0 else 0xffffff;
    var cells: [2]Cell = undefined;
    const count = try render(std.testing.allocator, &atlas, &pixels, 2, &cells);
    try std.testing.expectEqual(2, count);
}

test "mixed single and double advances fill a row on their common grid" {
    const inputs: [2]Input = .{
        .{ .codepoint = 'A', .advance = 8, .alpha = @splat(0) },
        .{ .codepoint = 'B', .advance = 16, .alpha = @splat(0) },
    };
    var atlas = try Atlas.init(std.testing.allocator, &inputs);
    defer atlas.deinit(std.testing.allocator);
    try std.testing.expectEqual(8, atlas.step());
    const pixels: [24 * 16]u32 = @splat(0);
    var output: [3]Cell = undefined;
    const cell_count = try render(std.testing.allocator, &atlas, &pixels, 24, &output);
    try std.testing.expectEqual(2, cell_count);
    try std.testing.expectEqual(24, output[0].advance + output[1].advance);
}

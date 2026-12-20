const std = @import("std");
const color = @import("color.zig");
const Scratch = @import("Scratch.zig");
const pixel_lanes = std.simd.suggestVectorLength(f32) orelse 1;

fn gaussian(comptime sigma: f32) [@as(usize, @ceil(3 * sigma))]f32 {
    const radius: usize = @ceil(3 * sigma);
    var weights: [radius]f32 = undefined;
    var sum: f32 = 1;
    for (0..radius) |i| {
        const x: f32 = @floatFromInt(radius - i);
        const weight = @exp(-0.5 * x * x / (sigma * sigma));
        weights[i] = weight;
        sum += 2 * weight;
    }
    for (&weights) |*weight| weight.* /= sum;
    return weights;
}

// Subtracting the centre keeps uniform areas exact.
fn convolve(samples: []const f32, output: []f32, comptime kernel: anytype, offsets: *const [kernel.len * 2 + 1]usize) void {
    const radius = kernel.len;
    var i: usize = 0;
    // Two SIMD batches share each pair of kernel offsets.
    inline for (.{ 2 * pixel_lanes, 1 }) |lanes| {
        const Values = @Vector(lanes, f32);
        while (i + lanes <= output.len) : (i += lanes) {
            const center: Values = samples[i + offsets[radius] ..][0..lanes].*;
            var value = center;
            for (kernel, 0..) |weight, j| {
                const left: Values = samples[i + offsets[j] ..][0..lanes].*;
                const right: Values = samples[i + offsets[radius * 2 - j] ..][0..lanes].*;
                value += ((left - center) + (right - center)) * @as(Values, @splat(weight));
            }
            output[i..][0..lanes].* = value;
        }
    }
}

const narrow_kernel = gaussian(0.51);
const medium_kernel = gaussian(1.95);
const wide_kernel = gaussian(4.5);
const max_radius = wide_kernel.len;

fn pad(row: []f32) void {
    @memset(row[0..max_radius], row[max_radius]);
    @memset(row[row.len - max_radius ..], row[row.len - max_radius - 1]);
}

fn horizontal(padded: []const f32, output: []f32, comptime kernel: anytype) void {
    const offsets = comptime blk: {
        var indices: [kernel.len * 2 + 1]usize = undefined;
        for (&indices, 0..) |*index, i| index.* = max_radius - kernel.len + i;
        break :blk indices;
    };
    convolve(padded, output, kernel, &offsets);
}

fn vertical(rows: []const f32, output: []f32, y: usize, height: usize, comptime kernel: anytype) void {
    const row_count = @divExact(rows.len, output.len);
    var offsets: [kernel.len * 2 + 1]usize = undefined;
    for (&offsets, 0..) |*offset, i| {
        const source = @min((y + i) -| kernel.len, height - 1);
        offset.* = (source % row_count) * output.len;
    }
    convolve(rows, output, kernel, &offsets);
}

fn blur(input: []const f32, tmp: []f32, padded: []f32, output: []f32, width: usize, stride: usize, comptime sigma: f32) void {
    const kernel = comptime gaussian(sigma);
    const height = @divExact(input.len, width);
    const row_count = @min(height, kernel.len * 2 + 1);
    const rows = tmp[0 .. row_count * width];
    const line = padded[0 .. width + 2 * max_radius];
    var next: usize = 0;
    for (0..height) |y| {
        while (next < @min(height, y + kernel.len + 1)) : (next += 1) {
            @memcpy(line[max_radius..][0..width], input[next * width ..][0..width]);
            pad(line);
            horizontal(line, rows[(next % row_count) * width ..][0..width], kernel);
        }
        vertical(rows, output[y * stride ..][0..width], y, height, kernel);
    }
}

pub const Field = enum {
    luminance,
    opacity,
    silhouette,
    plate,
};

pub fn intensity(pixels: []const u32, output: []f32, comptime field: Field) void {
    var i: usize = 0;
    inline for (.{ pixel_lanes, 1 }) |lanes| {
        const Pixels = @Vector(lanes, u32);
        const Values = @Vector(lanes, f32);
        while (i + lanes <= pixels.len) : (i += lanes) {
            const rgba: Pixels = pixels[i..][0..lanes].*;
            const alpha = rgba >> @as(@Vector(lanes, u5), @splat(24));
            if (field == .opacity) {
                output[i..][0..lanes].* = @as(Values, @floatFromInt(alpha));
                continue;
            }
            const mask: Pixels = @splat(255);
            const red = rgba & mask;
            const green = (rgba >> @as(@Vector(lanes, u5), @splat(8))) & mask;
            const blue = (rgba >> @as(@Vector(lanes, u5), @splat(16))) & mask;
            const sum = red * @as(Pixels, @splat(6)) + green * @as(Pixels, @splat(11)) + blue * @as(Pixels, @splat(3));
            const brightness = @as(Values, @floatFromInt(sum)) / @as(Values, @splat(20));
            const value: Values = switch (field) {
                .opacity => unreachable,
                .luminance => @select(f32, alpha == @as(Pixels, @splat(0)), @as(Values, @splat(255)), brightness),
                .silhouette => @as(Values, @splat(255)) - brightness,
                .plate => @select(f32, alpha == @as(Pixels, @splat(0)), @as(Values, @splat(0)), @as(Values, @splat(256)) - brightness),
            };
            output[i..][0..lanes].* = value;
        }
    }
}

pub fn lineScratchSize(width: usize, height: usize) usize {
    const row_count: usize = @min(height, 2 * max_radius + 1);
    return (3 * row_count + 3) * width + 2 * max_radius;
}

// The first row primes the lookahead. Later rows must be processed in order.
pub fn lineRow(pixels: []const u32, y: usize, output: []f32, scratch: []f32) void {
    const width = output.len;
    const height = @divExact(pixels.len, width);
    const row_count = @min(height, 2 * max_radius + 1);
    const plane = width * row_count;
    const narrow_rows = scratch[0..plane];
    const medium_rows = scratch[plane..][0..plane];
    const wide_rows = scratch[2 * plane ..][0..plane];
    const fine = scratch[3 * plane ..][0..width];
    const medium = scratch[3 * plane + width ..][0..width];
    const padded = scratch[3 * plane + 2 * width ..][0 .. width + 2 * max_radius];
    var next = if (y == 0) 0 else y + max_radius;
    while (next < @min(height, y + max_radius + 1)) : (next += 1) {
        const start = (next % row_count) * width;
        intensity(pixels[next * width ..][0..width], padded[max_radius..][0..width], .luminance);
        pad(padded);
        horizontal(padded, narrow_rows[start..][0..width], narrow_kernel);
        horizontal(padded, medium_rows[start..][0..width], medium_kernel);
        horizontal(padded, wide_rows[start..][0..width], wide_kernel);
    }
    vertical(narrow_rows, fine, y, height, narrow_kernel);
    vertical(medium_rows, medium, y, height, medium_kernel);
    vertical(wide_rows, output, y, height, wide_kernel);
    const source = pixels[y * width ..][0..width];
    var i: usize = 0;
    inline for (.{ pixel_lanes, 1 }) |lanes| {
        const Values = @Vector(lanes, f32);
        const Pixels = @Vector(lanes, u32);
        while (i + lanes <= width) : (i += lanes) {
            const rgba: Pixels = source[i..][0..lanes].*;
            const narrow: Values = fine[i..][0..lanes].*;
            const mid: Values = medium[i..][0..lanes].*;
            const wide: Values = output[i..][0..lanes].*;
            const local = mid - narrow;
            const broad = (wide - narrow) * @as(Values, @splat(0.64));
            const dark = (@as(Values, @splat(68)) - narrow) * @as(Values, @splat(0.4));
            const contrast = @select(f32, local > broad, local, broad);
            const stroke = @select(f32, dark > contrast, dark, contrast);
            output[i..][0..lanes].* = @select(f32, rgba < @as(Pixels, @splat(1 << 24)), @as(Values, @splat(0)), stroke);
        }
    }
}

pub fn hasTransparent(pixels: []const u32, comptime threshold: u8) bool {
    var index: usize = 0;
    inline for (.{ pixel_lanes, 1 }) |lanes| {
        const Pixels = @Vector(lanes, u32);
        const cutoff: Pixels = @splat(@as(u32, threshold) << 24);
        while (index + lanes <= pixels.len) : (index += lanes) {
            const rgba: Pixels = pixels[index..][0..lanes].*;
            if (@reduce(.Or, rgba < cutoff)) return true;
        }
    }
    return false;
}

// The Fourier fit needs the fine blur again for contrast sampling.
pub fn edges(allocator: std.mem.Allocator, scratch: *std.ArrayList(f32), pixels: []const u32, width: usize, fine: []f32, field: []f32, stride: usize) !void {
    intensity(pixels, fine, .luminance);
    if (hasTransparent(pixels, 255)) {
        var total: f32 = 0;
        var weight: f32 = 0;
        for (pixels, fine) |pixel, brightness| {
            const alpha: f32 = @floatFromInt(pixel >> 24);
            total += alpha * brightness;
            weight += alpha;
        }
        // Choose a contrasting background so white ink remains visible.
        const paper: f32 = if (total > 127.5 * weight) 0 else 255;
        var i: usize = 0;
        inline for (.{ pixel_lanes, 1 }) |lanes| {
            const Values = @Vector(lanes, f32);
            const background: Values = @splat(paper);
            while (i + lanes <= pixels.len) : (i += lanes) {
                const rgba: @Vector(lanes, u32) = pixels[i..][0..lanes].*;
                const alpha: Values = @floatFromInt(rgba >> @as(@Vector(lanes, u5), @splat(24)));
                const brightness: Values = fine[i..][0..lanes].*;
                fine[i..][0..lanes].* = background + (brightness - background) * (alpha / @as(Values, @splat(255)));
            }
        }
    }
    const padded_width = width + max_radius * 2;
    try scratch.resize(allocator, padded_width + @min(pixels.len, width * (2 * gaussian(1.9).len + 1)));
    const padded = scratch.items[0..padded_width];
    const tmp = scratch.items[padded_width..];
    // The horizontal pass caches input rows before the vertical pass overwrites them.
    blur(fine, tmp, padded, field, width, stride, 1.9);
    blur(fine, tmp, padded, fine, width, width, 0.85);
    for (0..pixels.len / width) |y| {
        const row = field[y * stride ..][0..width];
        const narrow = fine[y * width ..][0..width];
        var x: usize = 0;
        inline for (.{ pixel_lanes, 1 }) |lanes| {
            const Values = @Vector(lanes, f32);
            while (x + lanes <= width) : (x += lanes) {
                const wide: Values = row[x..][0..lanes].*;
                row[x..][0..lanes].* = wide - @as(Values, narrow[x..][0..lanes].*);
            }
        }
    }
}

const none = std.math.maxInt(u32);

fn root(labels: []u32, start: u32) u32 {
    var i = start;
    while (labels[i] != i) {
        labels[i] = labels[labels[i]];
        i = labels[i];
    }
    return i;
}

pub const Segments = struct {
    boundary: Scratch,
    colors: Scratch,

    pub const empty: Segments = .{ .boundary = .empty, .colors = .empty };

    pub fn deinit(self: *Segments, allocator: std.mem.Allocator) void {
        self.boundary.deinit(allocator);
        self.colors.deinit(allocator);
    }
};

pub fn segment(allocator: std.mem.Allocator, workspace: *Segments, regions: []color.Channels, pixels: []const u32, labels: []u32, width: usize, target: usize) ![]u32 {
    const Edge = bitpack struct(u64) { a: u32, b: u32 };
    // The fourth lane stores area, which must not contribute to colour distance.
    const boundary = try workspace.boundary.get(allocator, Edge, pixels.len * 2);
    var active: usize = 0;
    var count: usize = 0;
    for (pixels, labels, 0..) |pixel, *label, i| {
        label.* = none;
        if (pixel >> 24 == 0) continue;
        const id: u32 = @intCast(i);
        label.* = id;
        regions[i] = .{ @floatFromInt(pixel & 255), @floatFromInt((pixel >> 8) & 255), @floatFromInt((pixel >> 16) & 255), 1 };
        count += 1;
        // Process left before top to break equal-cost ties consistently.
        if (i % width != 0 and labels[i - 1] != none) {
            boundary[active] = .{ .a = id - 1, .b = id };
            active += 1;
        }
        if (i >= width and labels[i - width] != none) {
            boundary[active] = .{ .a = labels[i - width], .b = id };
            active += 1;
        }
    }
    const max_merge_cost = 1e12;
    const cost_growth = 1.6;
    var limit: f32 = 0.6;
    while (active != 0 and limit < max_merge_cost) : (limit *= cost_growth) {
        var kept: usize = 0;
        for (boundary[0..active]) |edge| {
            const first = root(labels, edge.a);
            const second = root(labels, edge.b);
            if (first == second) continue;
            const reverse = regions[first][3] < regions[second][3];
            const parent = if (reverse) second else first;
            const child = if (reverse) first else second;
            const larger: color.ChannelVector = regions[parent];
            const smaller: color.ChannelVector = regions[child];
            const delta = smaller - larger;
            const distance = @reduce(.Add, color.distance_weights * delta * delta);
            const area = larger[3] + smaller[3];
            // Cross-multiply Ward's merge cost to avoid a division per edge.
            if (distance * larger[3] * smaller[3] > limit * area) {
                const pair: Edge = .{ .a = parent, .b = child };
                const repeat = kept != 0 and @backingInt(boundary[kept - 1]) == @backingInt(pair);
                boundary[kept] = pair;
                kept += @intFromBool(!repeat);
                continue;
            }
            labels[child] = parent;
            count -= 1;
            var merged = larger + delta * @as(color.ChannelVector, @splat(smaller[3] / area));
            merged[3] = area;
            regions[parent] = merged;
        }
        active = kept;
        if (count <= target) break;
    }
    // Reuse the retired boundary list to remap root IDs in raster order.
    const colors = try workspace.colors.get(allocator, u32, count);
    var index: u32 = 0;
    for (labels, 0..) |*label, i| {
        if (label.* == none) continue;
        label.* = root(labels, label.*);
        if (label.* != i) continue;
        const region = &regions[i];
        boundary[i].a = index;
        colors[index] = color.rgbToHex(region[0..3].*);
        index += 1;
    }
    for (labels) |*label| {
        if (label.* != none) label.* = boundary[label.*].a;
    }
    return colors;
}

test "flat and disjoint components keep one fill per connected area" {
    const pixels: [4]u32 = .{ 0xff123456, 0xff123456, 0xffffffff, 0xff123456 };
    var labels: [4]u32 = undefined;
    var workspace: Segments = .empty;
    defer workspace.deinit(std.testing.allocator);
    var regions: [pixels.len]color.Channels = undefined;
    const colors = try segment(std.testing.allocator, &workspace, &regions, &pixels, &labels, 4, 3);
    try std.testing.expectEqual(3, colors.len);
    try std.testing.expectEqual(labels[0], labels[1]);
    try std.testing.expect(labels[0] != labels[3] and labels[1] != labels[2]);
    try std.testing.expectEqual(@as(u32, 0x563412), colors[labels[0]]);
}

test "uniform white stays below the line threshold even on a one-pixel edge" {
    const data: [5]u32 = @splat(0xffffffff);
    var field: [5]f32 = undefined;
    var scratch: [lineScratchSize(1, data.len)]f32 = undefined;
    for (0..data.len) |y| lineRow(&data, y, field[y..][0..1], &scratch);
    for (field) |value| try std.testing.expect(value < 0.001);
}

test "transparent pixels split connected areas and are not assigned a paint colour" {
    const pixels: [3]u32 = .{ 0xff113355, 0x00113355, 0xff113355 };
    var labels: [3]u32 = undefined;
    var workspace: Segments = .empty;
    defer workspace.deinit(std.testing.allocator);
    var regions: [pixels.len]color.Channels = undefined;
    const colors = try segment(std.testing.allocator, &workspace, &regions, &pixels, &labels, 3, 2);
    try std.testing.expectEqual(2, colors.len);
    try std.testing.expectEqual(@as(u32, 0xffffffff), labels[1]);
    try std.testing.expect(labels[0] != labels[2]);
}

test "equal-cost merges keep the raster tie break across transparent gaps" {
    const pixels: [7]u32 = .{ 0xff000000, 0xff010101, 0xff020202, 0, 0xff020202, 0xff010101, 0xff000000 };
    var labels: [7]u32 = undefined;
    var workspace: Segments = .empty;
    defer workspace.deinit(std.testing.allocator);
    var regions: [pixels.len]color.Channels = undefined;
    const colors = try segment(std.testing.allocator, &workspace, &regions, &pixels, &labels, 7, 4);
    try std.testing.expectEqual(4, colors.len);
    try std.testing.expectEqualSlices(u32, &.{ 0, 0, 1, none, 2, 2, 3 }, &labels);
}

test "separable blur clamps the edges at odd and narrow widths" {
    const values: [6]f32 = .{ 0, 0.5, 1, 0.25, 0.75, 1 };
    var tmp: [values.len + 2 * max_radius * 3]f32 = undefined;
    var row: [3 + 2 * max_radius]f32 = undefined;
    var output: [values.len]f32 = undefined;
    for ([_]usize{ 1, 2, 3 }) |width| {
        blur(&values, &tmp, &row, &output, width, width, 0.51);
        const height = values.len / width;
        for (output, 0..) |result, i| {
            var sum: f32 = 0;
            var total: f32 = 0;
            for (0..5) |j| for (0..5) |k| {
                const x = std.math.clamp((i % width + k) -| 2, 0, width - 1);
                const y = std.math.clamp((i / width + j) -| 2, 0, height - 1);
                const dx = @as(f32, @floatFromInt(k)) - 2;
                const dy = @as(f32, @floatFromInt(j)) - 2;
                const w = @exp(-0.5 * (dx * dx + dy * dy) / (0.51 * 0.51));
                total += w;
                sum += w * values[y * width + x];
            };
            try std.testing.expectApproxEqAbs(sum / total, result, 0.000001);
        }
    }
}

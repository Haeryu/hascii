const std = @import("std");
const Geometry = @import("../Geometry.zig");
const vector = @import("../vector.zig");
const fills = @import("fills.zig");
const art_image = @import("../art_image.zig");
const contours = @import("../contours.zig");
const Scratch = @import("../Scratch.zig");

pub const Workspace = struct {
    regions: Scratch,
    segments: vector.Segments,
    boundary: fills.Boundaries,

    pub const empty: Workspace = .{ .regions = .empty, .segments = .empty, .boundary = .empty };

    pub fn deinit(self: *Workspace, allocator: std.mem.Allocator) void {
        self.regions.deinit(allocator);
        self.segments.deinit(allocator);
        self.boundary.edges.deinit(allocator);
        self.boundary.ids.deinit(allocator);
    }
};

pub const Options = struct {
    lines: bool = false,
    optimize: bool = false,
    detail: u7 = 50,
    smoothing: u7 = 50,
};

// Unsigned min/max preserve the order of finite non-negative luminance.
fn strokeField(allocator: std.mem.Allocator, rgba: []const u32, width: usize, scanner: *contours.Scanner) !void {
    const radius = 2;
    const min_contrast = 65;
    const max_ink_lift = 100;
    const height = rgba.len / width;
    try scanner.prepare(allocator, width, height);
    const Lanes = @Vector(4, u32);
    const Bounds = struct { low: [4]u32, high: [4]u32 };
    const stride = (width + 3) / 4;
    const window = radius * 2 + 1;
    const bound_words = stride * @min(height, window) * @sizeOf(Bounds) / @sizeOf(u32);
    try scanner.scratch.resize(allocator, bound_words + 4 * stride + 2 * radius);
    const bounds: []Bounds = @ptrCast(scanner.scratch.items[0..bound_words]);
    const padded: []u32 = @ptrCast(scanner.scratch.items[bound_words..]);
    var next: usize = 0;
    for (0..height) |y| {
        const end = @min(y + radius + 1, height);
        while (next < end) : (next += 1) {
            const row = scanner.row(next);
            vector.intensity(rgba[next * width ..][0..width], row, .luminance);
            @memset(padded[0..radius], @bitCast(row[0]));
            @memcpy(padded[radius..][0..width], @as([]const u32, @ptrCast(row)));
            @memset(padded[radius + width ..], @bitCast(row[width - 1]));
            for (bounds[(next % window) * stride ..][0..stride], 0..) |*block, i| {
                const start = i * 4;
                var low: Lanes = padded[start..][0..4].*;
                var high = low;
                for (1..2 * radius + 1) |offset| {
                    const samples: Lanes = padded[start + offset ..][0..4].*;
                    low = @min(low, samples);
                    high = @max(high, samples);
                }
                block.* = .{ .low = low, .high = high };
            }
        }
        const output = scanner.row(y);
        for (0..stride) |i| {
            const first = y -| radius;
            var low: Lanes = bounds[(first % window) * stride + i].low;
            var high: Lanes = bounds[(first % window) * stride + i].high;
            for (first + 1..end) |k| {
                const other = bounds[(k % window) * stride + i];
                low = @min(low, @as(Lanes, other.low));
                high = @max(high, @as(Lanes, other.high));
            }
            const minimum: [4]f32 = @bitCast(low);
            const maximum: [4]f32 = @bitCast(high);
            for (0..@min(4, width - i * 4)) |lane| {
                const shadow: f32 = minimum[lane];
                const light: f32 = maximum[lane];
                const contrast = (light - shadow) * 0.5;
                const threshold = light - if (contrast > min_contrast) contrast else min_contrast;
                const pixel = &output[i * 4 + lane];
                pixel.* = (if (threshold < shadow + max_ink_lift) threshold else shadow + max_ink_lift) - pixel.*;
            }
        }
    }
}

pub fn trace(allocator: std.mem.Allocator, out: *Geometry, rgba: []const u32, width: usize, options: Options) !usize {
    if (options.detail > 100 or options.smoothing > 100) return error.BadSize;
    const source: art_image.Image = try .init(rgba, width);

    const fill_count_index = try out.beginWords(allocator);
    var count: usize = 0;
    const detail = @exp2((@as(f32, @floatFromInt(options.detail)) - 50) / 30);
    const tolerance = @exp2((@as(f32, @floatFromInt(options.smoothing)) - 50) / 35) *
        (if (options.optimize) @as(f32, 1.65) else 1);
    if (options.lines) {
        out.releaseWorkspace(allocator);
        try out.scanner.lines(allocator, rgba, width);
        count = try contours.write(allocator, out, null, 8.8 / detail, 0.35 * tolerance);
    } else {
        {
            const base = if (options.optimize) @min(2200, (rgba.len + 239) / 240) else @min(8500, (rgba.len + 64) / 65);
            const target = @max(1, @as(usize, @round(@as(f32, @floatFromInt(base)) * detail)));
            const workspace = out.workspace(allocator, .svg);
            // The stroke pass overwrites the grid only after the fill pass finishes.
            try out.scanner.prepare(allocator, width, rgba.len / width);
            const labels: []u32 = @ptrCast(out.scanner.grid.items[0..rgba.len]);
            const grid = try workspace.boundary.mergeGrid(allocator, rgba.len);
            const colors = try vector.segment(allocator, &workspace.segments, grid, rgba, labels, width, target);
            count = try fills.write(allocator, out, &source, labels, colors, 0.4 * tolerance);
            out.words.items[fill_count_index] = @intCast(count);
        }
        try strokeField(allocator, rgba, width, &out.scanner);
        count += try contours.write(allocator, out, rgba, 0.01, 0.35 * tolerance);
    }
    return count;
}

test "fully transparent source produces an empty SVG in every style" {
    const pixels: [20]u32 = @splat(0x00ffff00);
    for ([_]Options{ .{}, .{ .optimize = true }, .{ .lines = true } }) |style| {
        var out: Geometry = .empty;
        defer out.deinit(std.testing.allocator);
        try std.testing.expectEqual(0, try trace(std.testing.allocator, &out, &pixels, 5, style));
        try std.testing.expectEqualSlices(i32, &.{0}, out.words.items);
    }
}

test "a high contrast ring yields a single line path with a hole" {
    var pixels: [32 * 32]u32 = @splat(0xffffffff);
    for (6..26) |y| for (6..26) |x| {
        if (y < 9 or y >= 23 or x < 9 or x >= 23) pixels[y * 32 + x] = 0xff000000;
    };
    var out: Geometry = .empty;
    defer out.deinit(std.testing.allocator);
    try std.testing.expectEqual(1, try trace(std.testing.allocator, &out, &pixels, 32, .{ .lines = true }));
    try std.testing.expectEqual(out.words.items.len - 3, @as(usize, @intCast(out.words.items[2])));
}

test "stroke bounds agree with a clipped 5 by 5 neighborhood across SIMD tails" {
    for (1..12) |width| {
        var pixels: [77]u32 = undefined;
        var scanner: contours.Scanner = .empty;
        defer scanner.deinit(std.testing.allocator);
        var grey: [77]f32 = undefined;
        const count = 7 * width;
        for (pixels[0..count], 0..) |*pixel, i| {
            pixel.* = if (i % 9 == 0) 0 else 0xff000000 | @as(u32, @intCast(i * 71551));
        }
        vector.intensity(pixels[0..count], grey[0..count], .luminance);
        try strokeField(std.testing.allocator, pixels[0..count], width, &scanner);
        for (0..count) |i| {
            const x = i % width;
            const y = i / width;
            var low: f32 = 255;
            var high: f32 = 0;
            for (y -| 2..@min(y + 3, 7)) |row| for (x -| 2..@min(x + 3, width)) |column| {
                const sample = grey[row * width + column];
                low = @min(low, sample);
                high = @max(high, sample);
            };
            const expected: f32 = @floatCast(@min(high - @max(65, (high - low) * 0.5), low + 100) - grey[i]);
            try std.testing.expectEqual(expected, scanner.row(y)[x]);
        }
    }
}

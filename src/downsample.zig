const std = @import("std");
const color = @import("color.zig");

pub const Target = enum {
    pixel,
    block,
};

fn mean(pixels: []const u32, stride: usize) color.Channels {
    const Pixels = @Vector(4, u32);
    var columns: [4][4]u32 = @splat(@splat(0));
    for (0..4) |y| {
        const rgba: @Vector(4, u32) = pixels[y * stride ..][0..4].*;
        const mask: @Vector(4, u32) = @splat(255);
        const alpha = rgba >> @as(@Vector(4, u5), @splat(24));
        columns[3] = @as(Pixels, columns[3]) + alpha;
        for (0..3) |channel| {
            const component = (rgba >> @as(@Vector(4, u5), @splat(@intCast(channel * 8)))) & mask;
            columns[channel] = @as(Pixels, columns[channel]) + alpha * component;
        }
    }
    var sum: [4]u32 = undefined;
    for (&columns, &sum) |*channel, *total| total.* = @reduce(.Add, @as(Pixels, channel.*));
    const weight: f32 = @floatFromInt(@max(1, sum[3]));
    return @as(color.ChannelVector, @floatFromInt(@as(@Vector(4, u32), sum))) / color.ChannelVector{ weight, weight, weight, 16 };
}

fn guide(rows: []const color.Channels, width: usize, height: usize, x: usize, y: usize) color.Channels {
    var total: f32 = 0;
    var sum: color.ChannelVector = @splat(0);
    for (y -| 1..@min(y + 2, height)) |sample_y| for (x -| 1..@min(x + 2, width)) |sample_x| {
        const sample = rows[(sample_y % 3) * width + sample_x];
        const weight = sample[3] * (if (x == sample_x) @as(f32, 2) else 1) * (if (y == sample_y) @as(f32, 2) else 1);
        sum += @as(color.ChannelVector, sample) * @as(color.ChannelVector, @splat(weight));
        total += weight;
    };
    return sum / @as(color.ChannelVector, @splat(if (total > 0.0001) total else 0.0001));
}

// Block matching already compares the full texture, so it needs less contrast correction.
fn detail(pixels: []const u32, stride: usize, reference: *const color.Channels, average: *const color.Channels, target: Target) color.RGBA {
    var sum: [4]f32 = @splat(0);
    var total: f32 = 0;
    for (0..4) |y| {
        const row: @Vector(4, u32) = pixels[y * stride ..][0..4].*;
        var colors: [3]color.Channels = undefined;
        var distance: color.ChannelVector = @splat(0);
        for (0..3) |k| {
            const channel: color.ChannelVector = @floatFromInt((row >> @as(@Vector(4, u5), @splat(@intCast(8 * k)))) & @as(@Vector(4, u32), @splat(255)));
            colors[k] = channel;
            const delta = channel - @as(color.ChannelVector, @splat(reference[k]));
            distance += delta * delta;
        }
        const weight = @sqrt(distance) * @as(color.ChannelVector, @floatFromInt(row >> @as(@Vector(4, u5), @splat(24))));
        const weights: [4]f32 = weight;
        for (weights) |value| total += value;
        for (&colors, 0..) |*channel, k| {
            const weighted: color.Channels = @as(color.ChannelVector, channel.*) * weight;
            for (weighted) |value| sum[k] += value;
        }
    }
    const base: color.ChannelVector = average.*;
    const adjusted = if (total > 0) @as(color.ChannelVector, sum) / @as(color.ChannelVector, @splat(total)) else base;
    const value = switch (target) {
        .pixel => (adjusted + base) * @as(color.ChannelVector, @splat(0.5)),
        .block => base + (adjusted - base) * @as(color.ChannelVector, @splat(0.25)),
    };
    var rgba = value;
    rgba[3] = average[3];
    const half: color.ChannelVector = @splat(0.5);
    const bytes: @Vector(4, u8) = @trunc(@select(f32, rgba < half, @as(color.ChannelVector, @splat(0)), rgba + half));
    return .fromChannels(.{ bytes[0], bytes[1], bytes[2] }, bytes[3]);
}

// Read ahead before overwriting the source during in-place reduction.
pub fn reduce(allocator: std.mem.Allocator, scratch: *std.ArrayList(color.Channels), source: []const u32, output: []u32, width: usize, target: Target) !void {
    if (width == 0 or output.len == 0 or output.len % width != 0) return error.BadSize;
    const border: usize = @intFromBool(target == .block);
    const padded_width = width + 2 * border;
    const height = @divExact(output.len, width);
    const padded_height = height + 2 * border;
    if (source.len % 16 != 0 or source.len / 16 != try std.math.mul(usize, padded_width, padded_height)) return error.BadSize;
    try scratch.resize(allocator, padded_width * @min(padded_height, 3));
    var next: usize = 0;
    for (0..height) |row| {
        const y = row + border;
        while (next < @min(y + 2, padded_height)) : (next += 1) {
            const input = source[next * padded_width * 16 ..];
            for (scratch.items[(next % 3) * padded_width ..][0..padded_width], 0..) |*cell, x| {
                cell.* = mean(input[x * 4 ..], padded_width * 4);
            }
        }
        const averages = scratch.items[(y % 3) * padded_width ..][0..padded_width];
        const input = source[y * 16 * padded_width ..];
        for (output[row * width ..][0..width], 0..) |*pixel, col| {
            const x = col + border;
            const average = &averages[x];
            pixel.* = if (average[3] == 0) 0 else @backingInt(detail(input[4 * x ..], padded_width * 4, &guide(scratch.items, padded_width, padded_height, x, y), average, target));
        }
    }
}

test "a thin dark line survives the reduction without darkening transparent margins" {
    var data: [12 * 4]u32 = @splat(0xffffffff);
    for (0..4) |y| {
        data[y * 12 + 5] = 0xff000000;
        @memset(data[y * 12 + 8 ..][0..4], 0);
    }
    var reduced: [3]u32 = undefined;
    var scratch: std.ArrayList(color.Channels) = .empty;
    defer scratch.deinit(std.testing.allocator);
    try reduce(std.testing.allocator, &scratch, &data, &reduced, 3, .pixel);
    try std.testing.expectEqual(@as(u32, 0xffffffff), reduced[0]);
    try std.testing.expect((reduced[1] & 255) < 192);
    try std.testing.expectEqual(@as(u32, 0), reduced[2]);
}

test "in-place reduction preserves lookahead rows across the tile border" {
    var scratch: std.ArrayList(color.Channels) = .empty;
    defer scratch.deinit(std.testing.allocator);
    const width = 5;
    const height = 7;
    var pixels: [(width + 2) * (height + 2) * 16]u32 = undefined;
    for ([_]Target{ .pixel, .block }) |target| {
        const border: usize = @intFromBool(target == .block);
        const source = pixels[0 .. (width + 2 * border) * (height + 2 * border) * 16];
        for (source, 0..) |*rgba, i| rgba.* = @as(u32, @intCast(i)) *% 0x91234567;
        var expected: [width * height]u32 = undefined;
        try reduce(std.testing.allocator, &scratch, source, &expected, width, target);
        try reduce(std.testing.allocator, &scratch, source, source[0..expected.len], width, target);
        try std.testing.expectEqualSlices(u32, &expected, source[0..expected.len]);
        try std.testing.expectEqual(3 * (width + 2 * border), scratch.items.len);
    }
}

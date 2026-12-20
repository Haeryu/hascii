const std = @import("std");
const art = @import("../art_image.zig");
const vector = @import("../vector.zig");
const colorspace = @import("../color.zig");

pub const Tone = enum(u32) {
    original,
    pastel,
    poster,
    watercolor,
    manga,
    comics,
};

const poster_radius = 1.7;
const lanes = std.simd.suggestVectorLength(f32) orelse 1;
const Pixels = @Vector(lanes, u32);
const Channel = @Vector(lanes, f32);
const ColorPlanes = [3][lanes]f32;
const zero: [lanes]f32 = @splat(0);
const one: [lanes]f32 = @splat(1);
const half: [lanes]f32 = @splat(0.5);
const white: [lanes]f32 = @splat(255);
const alpha_mask: [lanes]u32 = @splat(0xff000000);

fn unpack(pixels: Pixels) ColorPlanes {
    var colors: ColorPlanes = undefined;
    for (0..3) |channel| {
        colors[channel] = @as(Channel, @floatFromInt((pixels >> @as(@Vector(lanes, u5), @splat(@intCast(8 * channel)))) & @as(Pixels, @splat(255))));
    }
    return colors;
}

fn pack(colors: *const ColorPlanes, pixels: Pixels) Pixels {
    var result = pixels & alpha_mask;
    for (colors, 0..) |*samples, index| {
        const channel: Channel = samples.*;
        const positive = @select(f32, channel < half, zero, channel + half);
        const bytes: Pixels = @min(@as(Pixels, @trunc(positive)), @as(Pixels, @splat(255)));
        result |= bytes << @as(@Vector(lanes, u5), @splat(@intCast(8 * index)));
    }
    return @select(u32, result & alpha_mask == @as(Pixels, @splat(0)), pixels, result);
}

fn luminance(rgb: *const ColorPlanes) Channel {
    return rgb[0] * @as(Channel, @splat(colorspace.luma_weights[0])) +
        rgb[1] * @as(Channel, @splat(colorspace.luma_weights[1])) +
        rgb[2] * @as(Channel, @splat(colorspace.luma_weights[2]));
}

fn wash(image: *const art.Image, x: f32, y: f32, radius: f32, center: *const ColorPlanes) ColorPlanes {
    var sum = center.*;
    var total: Channel = one;
    const color_variance: Channel = @splat(8500);
    const offsets: [3]f32 = .{ -radius, 0, radius };
    var columns: [offsets.len]i32 = undefined;
    var rows: [offsets.len][]const u32 = undefined;
    for (offsets, &rows, &columns) |offset, *row, *col| {
        const index: u16 = @trunc(colorspace.clampFinite(y + offset, 0, @as(f32, @floatFromInt(image.height - 1))));
        row.* = @ptrCast(image.data[@as(usize, index) * image.width ..][0..image.width]);
        col.* = @floor(x + offset);
    }
    // One neighbour at a time keeps fewer colour vectors live in the WASM loop.
    for (0..rows.len * columns.len) |i| {
        const row = rows[i / columns.len];
        const column = columns[i % columns.len];
        var pixels: [lanes]u32 = undefined;
        if (column >= 0 and column + lanes <= row.len) {
            pixels = row[@intCast(column)..][0..lanes].*;
        } else {
            const last_column: i32 = @intCast(row.len - 1);
            for (0..lanes) |lane| pixels[lane] = row[@intCast(std.math.clamp(column + @as(i32, @intCast(lane)), 0, last_column))];
        }
        const color = unpack(pixels);
        var distance: Channel = zero;
        for (0..3) |channel| {
            const delta = @as(Channel, color[channel]) - center[channel];
            distance += delta * delta;
        }
        const weight = @select(f32, @as(Pixels, pixels) & alpha_mask == @as(Pixels, @splat(0)), zero, one / (one + distance / color_variance));
        for (0..3) |channel| sum[channel] = @as(Channel, sum[channel]) + color[channel] * weight;
        total += weight;
    }
    for (&sum) |*channel| channel.* = @as(Channel, channel.*) / total;
    return sum;
}

// Round ties away from zero to preserve ink levels at poster boundaries.
fn quantize(color: Channel, step: f32, spacing: f32) Channel {
    const scaled = color / @as(Channel, @splat(step));
    const lower = @floor(@abs(scaled));
    const nearest = @select(f32, @abs(scaled) >= lower + half, lower + one, lower);
    return @select(f32, scaled < zero, -nearest, nearest) * @as(Channel, @splat(spacing));
}

fn screen(x: Channel, y: Channel, coverage: Channel) Channel {
    const dx = x - @floor(x + half);
    const dy = y - @floor(y + half);
    const radius = @sqrt(coverage / @as(Channel, @splat(std.math.pi)));
    return colorspace.clampFinite(half + (radius - @sqrt(dx * dx + dy * dy)) * @as(Channel, @splat(9)), zero, one);
}

fn mix(start: Channel, end: Channel, amount: Channel) Channel {
    return start + (end - start) * amount;
}

fn printInk(mode: Tone, image: *const art.Image, x: f32, y: f32, scale: f32, source: *const ColorPlanes, brightness: Channel, edge: Channel) ColorPlanes {
    const edge_ink = colorspace.clampFinite((edge - @as(Channel, @splat(5))) / @as(Channel, @splat(15)), zero, one);
    const pitch: Channel = @splat(if (mode == .manga) 6.1 * scale else 8.4 * scale);
    const diagonal: Channel = @splat(0.7071);
    const xs = @as(Channel, @splat(x)) + @as(Channel, @floatFromInt(std.simd.iota(u32, lanes)));
    const ys: Channel = @splat(y);
    const screen_x = (xs + ys) * diagonal / pitch;
    const screen_y = (ys - xs) * diagonal / pitch;
    const lightness = brightness / white;
    if (mode == .manga) {
        const density = colorspace.clampFinite((@as(Channel, @splat(0.95)) - lightness) * @as(Channel, @splat(1.11)), zero, one);
        const invert = density > @as(Channel, @splat(0.54));
        const shift = @select(f32, invert, half, zero);
        const dots = screen(screen_x + shift, screen_y + shift, @select(f32, invert, one - density, density));
        const pattern = @select(f32, invert, one - dots, dots);
        const highlights = @select(f32, lightness > @as(Channel, @splat(0.935)), zero, pattern);
        const black = @select(f32, lightness < @as(Channel, @splat(0.24)), one, highlights);
        return @splat(white * (one - @select(f32, edge_ink > black, edge_ink, black)));
    }
    var colors: ColorPlanes = undefined;
    const flat = wash(image, x, y, poster_radius * scale, source);
    const density = colorspace.clampFinite(@as(Channel, @splat(0.91)) - lightness, zero, @as(Channel, @splat(0.68)));
    const key = colorspace.clampFinite((@as(Channel, @splat(0.245)) - lightness) * @as(Channel, @splat(10)), edge_ink, one);
    const key_color: [3]f32 = .{ 14, 13, 32 };
    const shift: Channel = @splat(0.22);
    const absorption: ColorPlanes = .{
        @as(Channel, @splat(0.55)) * screen(screen_x + shift, screen_y, density * @as(Channel, @splat(0.46))),
        @as(Channel, @splat(0.61)) * screen(screen_x - shift, screen_y - @as(Channel, @splat(0.14)), density * @as(Channel, @splat(0.38))),
        @as(Channel, @splat(0.58)) * screen(screen_x, screen_y, density * @as(Channel, @splat(0.52))),
    };
    for (0..3) |channel| {
        const vivid = mix(brightness, flat[channel], @splat(1.92));
        const base = quantize(vivid, 49, 51);
        const printed = base * (@as(Channel, one) - absorption[channel]);
        colors[channel] = mix(printed, @splat(key_color[channel]), key);
    }
    return colors;
}

pub const Workspace = struct {
    pending: std.ArrayList(u32),
    lines: std.ArrayList(f32),

    pub const empty: Workspace = .{ .pending = .empty, .lines = .empty };

    pub fn deinit(self: *Workspace, allocator: std.mem.Allocator) void {
        self.pending.deinit(allocator);
        self.lines.deinit(allocator);
        self.* = undefined;
    }
};

pub fn apply(allocator: std.mem.Allocator, workspace: *Workspace, pixels: []u32, width: usize, mode: Tone) !void {
    if (mode == .original) return;
    const image: art.Image = try .init(pixels, width);
    const height: usize = image.height;
    const scale = std.math.clamp(@as(f32, @floatFromInt(@min(image.width, image.height))) / 720, 0.48, 3);
    const ink = mode == .manga or mode == .comics;
    const radius: f32 = switch (mode) {
        .poster, .comics => poster_radius * scale,
        .watercolor => 8 * scale,
        else => 0,
    };
    // Delay writes until the wash kernel has finished reading the original row.
    const rows = if (radius > 0) @min(height, 1 + @as(usize, @ceil(radius))) else 0;
    try workspace.pending.resize(allocator, rows * width);
    if (ink) {
        const size = width + vector.lineScratchSize(width, height);
        workspace.lines.clearRetainingCapacity();
        try workspace.lines.ensureTotalCapacityPrecise(allocator, size);
        _ = workspace.lines.addManyAsSliceAssumeCapacity(size);
    }
    var random: art.Random = .init;
    for (0..height) |row| {
        const output = if (rows == 0) pixels[row * width ..][0..width] else delayed: {
            const slot = workspace.pending.items[(row % rows) * width ..][0..width];
            if (row >= rows) @memcpy(pixels[(row - rows) * width ..][0..width], slot);
            break :delayed slot;
        };
        if (ink) vector.lineRow(pixels, row, workspace.lines.items[0..width], workspace.lines.items[width..]);
        const y: f32 = @floatFromInt(row);
        const phase = if (mode == .watercolor) @sin(y * 0.06) else 0;
        const amplitude = if (mode == .watercolor) @sin(y * 0.12) else 0;
        var column: usize = 0;
        while (column < width) : (column += lanes) {
            const x: f32 = @floatFromInt(column);
            const pixel_index = row * width + column;
            const count = @min(width - column, lanes);
            var batch: [lanes]u32 = @splat(0);
            if (count == lanes) {
                batch = pixels[pixel_index..][0..lanes].*;
            } else @memcpy(batch[0..count], pixels[pixel_index..][0..count]);
            const source = unpack(batch);
            const brightness = luminance(&source);
            var colors: ColorPlanes = undefined;
            switch (mode) {
                .pastel => {
                    const paper_start: [3]f32 = .{ 209, 202, 249 };
                    const paper_end: [3]f32 = .{ 255, 248, 228 };
                    for (0..3) |channel| {
                        const paper = mix(@splat(paper_start[channel]), @splat(paper_end[channel]), brightness / white);
                        const soft = mix(brightness, source[channel], @splat(1.12));
                        colors[channel] = mix(soft, paper, @splat(0.36));
                    }
                },
                .poster => {
                    const flat = wash(&image, x, y, radius, &source);
                    const lightness = luminance(&flat);
                    for (0..3) |channel| {
                        const vivid = mix(lightness, flat[channel], @splat(1.48));
                        colors[channel] = quantize(vivid - @as(Channel, @splat(12)), 32, 35);
                    }
                },
                .watercolor => {
                    const near = wash(&image, x, y, 2.6 * scale, &source);
                    const far = wash(&image, x, y, radius, &near);
                    var wet: ColorPlanes = undefined;
                    for (0..3) |channel| wet[channel] = mix(near[channel], far[channel], @splat(0.54));
                    const pigment = colorspace.clampFinite((luminance(&far) - brightness) * @as(Channel, @splat(0.74)), zero, @as(Channel, @splat(52)));
                    var grain: [lanes]f32 = @splat(0);
                    // Transparent pixels must not advance the grain sequence.
                    for (0..lanes) |lane| if (batch[lane] >> 24 != 0) {
                        const fibre = (random.unit() + random.unit() - 1) * 13;
                        const bloom = 4 * @sin((x + @as(f32, @floatFromInt(lane))) * 0.082 + phase) * amplitude;
                        grain[lane] = fibre + bloom;
                    };
                    const paper: [3]f32 = .{ 255, 251, 242 };
                    const lightness = luminance(&wet);
                    for (0..3) |channel| {
                        const color = mix(lightness, wet[channel], @splat(1.34));
                        colors[channel] = mix(color, @splat(paper[channel]), @splat(0.19)) + (@as(Channel, grain) - pigment);
                    }
                },
                .manga, .comics => {
                    var edge: [lanes]f32 = @splat(0);
                    if (count == lanes) {
                        edge = workspace.lines.items[column..][0..lanes].*;
                    } else @memcpy(edge[0..count], workspace.lines.items[column..][0..count]);
                    colors = printInk(mode, &image, x, y, scale, &source, brightness, edge);
                },
                .original => unreachable,
            }
            batch = pack(&colors, batch);
            if (count == lanes) {
                output[column..][0..lanes].* = batch;
            } else @memcpy(output[column..][0..count], batch[0..count]);
        }
    }
    for (height - rows..height) |row| {
        @memcpy(pixels[row * width ..][0..width], workspace.pending.items[(row % rows) * width ..][0..width]);
    }
}

test "tones preserve alpha and manga is achromatic" {
    var workspace: Workspace = .empty;
    defer workspace.deinit(std.testing.allocator);
    for ([_]Tone{ .pastel, .poster, .watercolor, .manga, .comics }) |mode| {
        var pixels: [4]u32 = .{ 0, 0x800f35ee, 0xffcb5678, 0xffffffff };
        try apply(std.testing.allocator, &workspace, &pixels, 2, mode);
        try std.testing.expectEqual(0, pixels[0]);
        try std.testing.expectEqual(128, pixels[1] >> 24);
        if (mode == .manga) for (pixels) |pixel| {
            try std.testing.expectEqual(pixel & 255, (pixel >> 8) & 255);
            try std.testing.expectEqual(pixel & 255, (pixel >> 16) & 255);
        };
    }
}

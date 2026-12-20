const colors = @import("../color.zig");
const std = @import("std");
const Geometry = @import("../Geometry.zig");
const art = @import("../art_image.zig");

pub fn stipple(allocator: std.mem.Allocator, image: *const art.Image, out: *Geometry, dot_count: u18, gain_percent: u8, variant: u2) !usize {
    const image_width: f32 = @floatFromInt(image.width);
    const image_height: f32 = @floatFromInt(image.height);
    const black_ink = variant == 1;
    var random: art.Random = .init;
    var count: usize = 0;
    const pitch = @sqrt(image_width * image_height / @as(f32, @floatFromInt(dot_count)));
    const gain = @as(f32, @floatFromInt(gain_percent)) / 100;
    for (0..if (black_ink) @as(u2, 1) else 2) |pass| {
        const base_pass = !black_ink and pass == 0;
        const step = pitch * (if (base_pass) @as(f32, 1.65) else 1);
        var y: f32 = 0;
        while (y < image_height) : (y += step) {
            var x: f32 = 0;
            while (x < image_width) : (x += step) {
                const sample_x = x + random.unit() * step;
                const sample_y = y + random.unit() * step;
                const pixel = image.sample(sample_x, sample_y);
                if (pixel.alpha == 0) continue;
                const rgb = pixel.toRGB();
                const darkness = 1 - colors.luminance(rgb) / 255;
                var radius = step * gain;
                if (black_ink) {
                    if (darkness < 0.24 and random.unit() * 0.24 > darkness) continue;
                    radius *= (0.23 + 0.6 * darkness) * (0.78 + random.unit() * 0.42);
                } else radius *= if (base_pass) @as(f32, 0.9) else 0.34 + random.unit() * 0.38;
                var dot = Geometry.tenths(.{ sample_x, sample_y, radius, 0 });
                if (dot[2] < 1) continue;
                dot[3] = @intCast(pixel.toHex());
                try out.addWords(allocator, &dot);
                count += 1;
            }
        }
    }
    return count;
}

pub fn halftone(allocator: std.mem.Allocator, image: *const art.Image, out: *Geometry, pitch_pixels: u16, gain_percent: u8, variant: u2) !usize {
    const image_width: f32 = @floatFromInt(image.width);
    const image_height: f32 = @floatFromInt(image.height);
    const pitch = @as(f32, @floatFromInt(@max(pitch_pixels, 4)));
    const gain = @as(f32, @floatFromInt(gain_percent)) / 100;
    const disk_coverage: f32 = 0.7854;
    const black_channel = 3;
    const screen_angles: [4]i32 = .{ 15, 75, 0, 45 };
    const center_x = image_width / 2;
    const center_y = image_height / 2;
    const extent = @sqrt(center_x * center_x + center_y * center_y) + pitch;
    var count: usize = 0;
    for ((if (variant == 0) @as(u2, 0) else black_channel)..screen_angles.len) |i| {
        const angle = @as(f32, @floatFromInt(screen_angles[i])) * (std.math.pi / 180.0);
        const cosine = @cos(angle);
        const sine = @sin(angle);
        try out.addWords(allocator, &.{ @intCast(i), screen_angles[i] });
        const start = try out.beginWords(allocator);
        var y = -extent;
        while (y <= extent) : (y += pitch) {
            var x = -extent;
            while (x <= extent) : (x += pitch) {
                const sample_x = center_x + x * cosine - y * sine;
                const sample_y = center_y + x * sine + y * cosine;
                if (sample_x < -pitch or sample_x > image_width + pitch or sample_y < -pitch or sample_y > image_height + pitch) continue;
                var average: colors.Vector = @splat(0);
                const sample_offset = pitch * 0.21;
                for ([_]f32{ -sample_offset, sample_offset }) |du| for ([_]f32{ -sample_offset, sample_offset }) |dv| {
                    average += @as(colors.Vector, image.sample(sample_x + du, sample_y + dv).toRGB());
                };
                average /= @as(colors.Vector, @splat(4 * 255));
                // Non-negative floats retain their ordering as unsigned bits.
                const peak: f32 = @bitCast(@reduce(.Max, @as(@Vector(3, u32), @bitCast(average))));
                const channel: [3]f32 = average;
                const coverage = switch (variant) {
                    0 => if (i == black_channel) 1 - peak else 1 - channel[i] / (if (peak > 0.001) peak else 0.001),
                    1 => 1 - colors.luminance(average),
                    else => 1 - 0.63 * colors.luminance(average),
                };
                const ink_fraction = colors.clampFinite(gain * coverage, 0, 1);
                // Beyond π/4 coverage, disks overlap before reaching the corners.
                const radius = pitch * (if (ink_fraction < disk_coverage) @sqrt(ink_fraction / std.math.pi) else 0.5 + (ink_fraction - disk_coverage) * 0.97);
                var dot = Geometry.tenths(.{ x, y, radius, 0 });
                if (dot[2] > 0) {
                    if (variant == 2) dot[3] = @intCast(colors.rgbToHex(average * @as(colors.Vector, @splat(255))));
                    try out.addWords(allocator, &dot);
                    count += 1;
                }
            }
        }
        out.endWords(start);
    }
    return count;
}

const Hatch = struct { x: f32, y: f32, radius: f32 };

fn mark(image: *const art.Image, pass: u1, along: f32, across: f32, pitch: f32, gain: f32) Hatch {
    const image_width: f32 = @floatFromInt(image.width);
    const image_height: f32 = @floatFromInt(image.height);
    const bend = image_height * (0.023 * @sin(along * 8 / image_width + across * 3 / image_height) + 0.012 * @sin(along * 14 / image_width - across * 6 / image_height));
    const x = if (pass == 0) along else across + bend * 0.75 + along * 0.38;
    const y = if (pass == 0) across + bend else along;
    const density = (1 - image.tone(x, y)) * gain;
    const width = if (pass == 0) 0.04 + 0.97 * density else (density - 0.41) * 1.58;
    return .{ .x = x, .y = y, .radius = pitch * 0.5 * colors.clampFinite(width, 0.0, 1.02) };
}

pub fn engrave(allocator: std.mem.Allocator, image: *const art.Image, out: *Geometry, spacing_pixels: u16, gain_percent: u8, original: bool) !usize {
    const image_width: f32 = @floatFromInt(image.width);
    const image_height: f32 = @floatFromInt(image.height);
    const pitch = @as(f32, @floatFromInt(@max(spacing_pixels, 2)));
    const gain = @as(f32, @floatFromInt(gain_percent)) / 100;
    var count: usize = 0;
    for (0..2) |pass| {
        const step = if (pass == 0) pitch else pitch * 1.14;
        const length = if (pass == 0) image_width else image_height;
        const segment_count: u32 = @ceil(length / @max(1, 0.36 * pitch));
        var across = image_height * (if (pass == 0) @as(f32, -0.04) else -0.42);
        const end = if (pass == 0) image_height * 1.04 else image_width + image_height * 0.04;
        while (across < end) : (across += step) {
            const stop_count: u16 = if (original) @max(2, @as(u16, @ceil(length / 9))) + 1 else 0;
            try out.addWords(allocator, &.{ @intCast(pass), @intCast(stop_count) });
            for (0..stop_count) |k| {
                const fraction = @as(f32, @floatFromInt(k)) / @as(f32, @floatFromInt(stop_count - 1));
                const sample = mark(image, @intCast(pass), fraction * length, across, pitch, gain);
                const color = colors.rgbToHex(@as(colors.Vector, image.sample(sample.x, sample.y).toRGB()) * @as(colors.Vector, @splat(0.76)));
                try out.addWords(allocator, &.{@intCast(color)});
            }
            // Reverse the second edge to close the stroke without crossing it.
            const start = try out.beginWords(allocator);
            const points = try out.words.addManyAsSlice(allocator, 4 * (segment_count + 1));
            for (0..segment_count + 1) |k| {
                const along = length * @as(f32, @floatFromInt(k)) / @as(f32, @floatFromInt(segment_count));
                const sample = mark(image, @intCast(pass), along, across, pitch, gain);
                const dx = if (pass == 0) 0 else sample.radius;
                const dy = if (pass == 0) sample.radius else 0;
                const pair = Geometry.tenths(.{ sample.x + dx, sample.y + dy, sample.x - dx, sample.y - dy });
                points[k * 2 ..][0..2].* = pair[0..2].*;
                points[points.len - 2 - k * 2 ..][0..2].* = pair[2..4].*;
            }
            out.endWords(start);
            count += 1;
        }
    }
    return count;
}

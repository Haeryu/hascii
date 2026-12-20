const colors = @import("../color.zig");
const std = @import("std");
const Geometry = @import("../Geometry.zig");
const art = @import("../art_image.zig");

pub fn strokes(allocator: std.mem.Allocator, out: *Geometry, image: *const art.Image, density: u8, pressure: u8, tool: u2, original: bool) !usize {
    const Brush = struct { spacing: f32, width: f32 };
    const brushes: [3]Brush = .{
        .{ .spacing = 4.3, .width = 1.5 },
        .{ .spacing = 4.6, .width = 0.96 },
        .{ .spacing = 7, .width = 4.8 },
    };
    if (tool >= brushes.len or density == 0 or density > 200) return error.InvalidOptions;
    const image_width: f32 = @floatFromInt(image.width);
    const image_height: f32 = @floatFromInt(image.height);
    const ballpoint = tool == 1;
    const pitch = brushes[tool].spacing * @sqrt(100 / @as(f32, @floatFromInt(density)));
    const stroke_width = brushes[tool].width * (@as(f32, @floatFromInt(pressure)) / 100);
    const sample_offset = 3;
    const stroke_steps = 5;
    const brightness_limit = 0.18;
    const angle_jitter: f32 = if (ballpoint) 0.08 else 0.29;
    const length_scale: f32 = if (ballpoint) 1.45 else 1;
    const tangent_weight = 7;
    var random: art.Random = .init;
    var stroke_count: usize = 0;
    // Follow edges most closely on the first pass. Crosshatch only in shadows.
    const hatch_angles: [3]f32 = .{ -0.87, 0.55, -1.35 };
    const shadow_thresholds: [3]f32 = .{ 0.03, 0.25, 0.52 };
    for (hatch_angles, shadow_thresholds, 0..) |hatch_angle, shadow_threshold, pass| {
        var y: f32 = 0;
        while (y < image_height) : (y += pitch) {
            var x: f32 = 0;
            while (x < image_width) : (x += pitch) {
                const sample_x = x + random.unit() * pitch;
                const sample_y = y + random.unit() * pitch;
                const darkness = 1 - image.tone(sample_x, sample_y);
                const coverage = colors.clampFinite((darkness - shadow_threshold) * 1.62, 0, 1);
                if (coverage <= random.unit()) continue;
                const gradient_x = image.tone(sample_x + sample_offset, sample_y) - image.tone(sample_x - sample_offset, sample_y);
                const gradient_y = image.tone(sample_x, sample_y + sample_offset) - image.tone(sample_x, sample_y - sample_offset);
                const tangent: Geometry.Vector = .{ -gradient_y, gradient_x };
                const angle = hatch_angle + (random.unit() - 0.5) * angle_jitter + 0.18 * @sin(0.024 * sample_x + 0.016 * sample_y);
                const axis: Geometry.Vector = .{ @cos(angle), @sin(angle) };
                const sign: f32 = if (@reduce(.Add, axis * tangent) < 0) -1 else 1;
                const direction = axis + tangent * @as(Geometry.Vector, @splat(if (pass == 0) sign * tangent_weight else sign));
                const unit_direction = direction / @as(Geometry.Vector, @splat(@sqrt(@reduce(.Add, direction * direction))));
                const normal: Geometry.Vector = .{ -unit_direction[1], unit_direction[0] };
                const center: Geometry.Vector = .{ sample_x, sample_y };
                const stroke_half_length = pitch * (1.4 + 2.2 * random.unit()) * length_scale;
                const thickness = stroke_width * (0.55 + 0.45 * random.unit()) * (0.48 + coverage * 0.7);
                const step = unit_direction * @as(Geometry.Vector, @splat(stroke_half_length / stroke_steps));
                var ends: [2]Geometry.Point = undefined;
                for (&ends, 0..) |*end, i| {
                    end.* = center;
                    const delta = if (i == 0) -step else step;
                    for (0..stroke_steps) |k| {
                        const candidate = end.* + delta;
                        if (k > 0 and image.tone(candidate[0], candidate[1]) > 1 - darkness + brightness_limit) break;
                        end.* = candidate;
                    }
                }
                const bend = (random.unit() - 0.5) * pitch * 0.52;
                const color = if (original) colors.rgbToHex(@as(colors.Vector, image.sample(sample_x, sample_y).toRGB()) * @as(colors.Vector, @splat(0.77))) else 0;
                try out.addWords(allocator, &.{@intCast(color)});
                const controls: [4]Geometry.Point = .{
                    ends[0],
                    center + normal * @as(Geometry.Vector, @splat(bend + thickness)),
                    ends[1],
                    center + normal * @as(Geometry.Vector, @splat(bend - thickness)),
                };
                for (0..2) |pair| {
                    const first = controls[pair * 2];
                    const second = controls[pair * 2 + 1];
                    try out.addWords(allocator, &Geometry.tenths(.{ first[0], first[1], second[0], second[1] }));
                }
                stroke_count += 1;
            }
        }
    }
    _ = try image.outlines(allocator, out, if (ballpoint) 12 else 9, 0.34);
    return stroke_count;
}

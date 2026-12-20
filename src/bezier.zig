const std = @import("std");
const Geometry = @import("Geometry.zig");

// Scaling first keeps symmetric arcs on the same side of the split threshold.
fn magnitude(delta: Geometry.Vector) f32 {
    const scale = if (@abs(delta[0]) > @abs(delta[1])) @abs(delta[0]) else @abs(delta[1]);
    if (scale == 0) return 0;
    const normalized = delta / @as(Geometry.Vector, @splat(scale));
    return @sqrt(Geometry.dot(normalized, normalized)) * scale;
}

fn direction(delta: Geometry.Vector) Geometry.Vector {
    const length = magnitude(delta);
    return if (length == 0) delta else delta / @as(Geometry.Vector, @splat(length));
}

pub fn smooth(points: []Geometry.Point, weight: f32) void {
    if (points.len < 3) return;
    const first = points[0];
    var previous: Geometry.Vector = points[points.len - 1];
    for (points, 0..) |*point, i| {
        const next: Geometry.Vector = if (i + 1 < points.len) points[i + 1] else first;
        const original: Geometry.Vector = point.*;
        point.* = original + Geometry.scaled(previous + next - Geometry.scaled(original, 2), weight);
        previous = original;
    }
}

// JS reads 1 or 3 coordinate pairs per segment, with 0 ending the contour.
fn vertex(point: Geometry.Vector) [2]i32 {
    return @as(@Vector(2, i32), @floor(point * @as(Geometry.Vector, @splat(10)) + @as(Geometry.Vector, @splat(0.5))));
}

const Fit = struct {
    points: []const Geometry.Point,
    lengths: []const f32,
    tolerance: f32,
    geometry: *Geometry,

    fn tangent(self: *const Fit, i: usize, forward: bool) Geometry.Vector {
        const index = if (i == self.points.len) 0 else i;
        const point: Geometry.Vector = self.points[index];
        const prev: Geometry.Vector = self.points[if (index == 0) self.points.len - 1 else index - 1];
        const next: Geometry.Vector = self.points[if (index + 1 == self.points.len) 0 else index + 1];
        const incoming = direction(point - prev);
        const outgoing = direction(next - point);
        if (Geometry.dot(incoming, outgoing) < 0.38) return if (forward) outgoing else incoming;
        return direction(next - prev);
    }

    fn line(self: *const Fit, allocator: std.mem.Allocator, end: Geometry.Point) std.mem.Allocator.Error!void {
        try self.geometry.addWords(allocator, &([1]i32{1} ++ vertex(end)));
    }

    fn arc(self: *const Fit, allocator: std.mem.Allocator, first: usize, last: usize, depth: u8) std.mem.Allocator.Error!void {
        const start: Geometry.Vector = self.points[first];
        const end: Geometry.Vector = self.points[if (last == self.points.len) 0 else last];
        const delta = end - start;
        const length = self.lengths[last] - self.lengths[first];
        if (last == first + 1 or length < 0.01) return self.line(allocator, end);
        // Straight runs need neither endpoint tangents nor a least-squares fit.
        const epsilon = self.tolerance * 0.7;
        for (first + 1..last) |j| {
            const t = (self.lengths[j] - self.lengths[first]) / length;
            const offset = self.points[j] - start - Geometry.scaled(delta, t);
            if (Geometry.dot(offset, offset) >= epsilon * epsilon) break;
        } else return self.line(allocator, end);
        const start_tangent = self.tangent(first, true);
        const end_tangent = self.tangent(last, false);
        var aa: f32 = 0;
        var bb: f32 = 0;
        var ab: f32 = 0;
        var ar: f32 = 0;
        var br: f32 = 0;
        for (first + 1..last) |j| {
            const t = (self.lengths[j] - self.lengths[first]) / length;
            const s = 1 - t;
            const start_weight = 3 * s * s * t;
            const end_weight = -3 * s * t * t;
            const relative = self.points[j] - start;
            const residual = relative - Geometry.scaled(delta, t * t * (3 - 2 * t));
            aa += start_weight * start_weight;
            bb += end_weight * end_weight;
            ab += start_weight * end_weight * Geometry.dot(start_tangent, end_tangent);
            ar += start_weight * Geometry.dot(start_tangent, residual);
            br += end_weight * Geometry.dot(end_tangent, residual);
        }

        const determinant = aa * bb - ab * ab;
        var start_length = (ar * bb - br * ab) / determinant;
        var end_length = (br * aa - ar * ab) / determinant;
        // The positive bounds also reject NaNs from a singular fit.
        if (!(start_length > 0 and start_length < length and end_length > 0 and end_length < length)) {
            start_length = magnitude(delta) / 3;
            end_length = start_length;
        }
        const control_start = start + Geometry.scaled(start_tangent, start_length);
        const control_end = end - Geometry.scaled(end_tangent, end_length);
        var worst: f32 = -1;
        var split = first + 1;
        for (first + 1..last) |j| {
            const t = (self.lengths[j] - self.lengths[first]) / length;
            const s = 1 - t;
            const fitted = Geometry.scaled(start, s * s * s) + Geometry.scaled(control_start, 3 * s * s * t) + Geometry.scaled(control_end, 3 * s * t * t) + Geometry.scaled(end, t * t * t);
            const curve_delta = fitted - self.points[j];
            const error_squared = Geometry.dot(curve_delta, curve_delta);
            if (error_squared > worst) {
                worst = error_squared;
                split = j;
            }
        }
        if (worst <= self.tolerance * self.tolerance) {
            try self.geometry.addWords(allocator, &([1]i32{3} ++ vertex(control_start) ++ vertex(control_end) ++ vertex(end)));
            return;
        }
        const max_fit_depth = 32;
        if (depth >= max_fit_depth) split = (first + last) / 2;
        try self.arc(allocator, first, split, depth + 1);
        try self.arc(allocator, split, last, depth + 1);
    }
};

pub fn write(allocator: std.mem.Allocator, geometry: *Geometry, points: []const Geometry.Point, tolerance: f32) !void {
    if (points.len < 3) return;
    try geometry.lengths.resize(allocator, points.len + 1);
    geometry.lengths.items[0] = 0;
    var split: usize = 1;
    var maximum: f32 = -1;
    for (points, 0..) |point, i| {
        const current: Geometry.Vector = point;
        const segment = points[if (i + 1 == points.len) 0 else i + 1] - current;
        geometry.lengths.items[i + 1] = geometry.lengths.items[i] + magnitude(segment);
        const offset = current - points[0];
        const distance = magnitude(offset);
        if (i > 0 and distance > maximum) {
            maximum = distance;
            split = i;
        }
    }
    const fit: Fit = .{ .points = points, .lengths = geometry.lengths.items, .geometry = geometry, .tolerance = tolerance };
    try geometry.addWords(allocator, &vertex(points[0]));
    try fit.arc(allocator, 0, split, 0);
    try fit.arc(allocator, split, points.len, 0);
    try geometry.addWords(allocator, &.{0});
}

test "closed straight segments need only their endpoints" {
    var out: Geometry = .empty;
    defer out.deinit(std.testing.allocator);
    try write(std.testing.allocator, &out, &.{ .{ 0, 0 }, .{ 1.5, 0 }, .{ 2.5, 0 }, .{ 1, 0 } }, 0.05);
    try std.testing.expectEqualSlices(i32, &.{ 0, 0, 1, 25, 0, 1, 0, 0, 0 }, out.words.items);
}

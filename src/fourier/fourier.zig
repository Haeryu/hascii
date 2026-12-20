const std = @import("std");
const sort = @import("../sort.zig");
const Geometry = @import("../Geometry.zig");
const contours = @import("../contours.zig");
const vector = @import("../vector.zig");
const Scratch = @import("../Scratch.zig");
const colors = @import("../color.zig");

pub const max_terms = 64;
pub const max_curves = 512;
const CurveCount = std.math.IntFittingRange(0, max_curves);

pub const Options = struct {
    terms: std.math.IntFittingRange(0, max_terms),
    curves: CurveCount,
    silhouette: bool,
};

const Arc = struct {
    points: []const Geometry.Point,
    start: u32,
    len: u32,
    closed: bool,
    score: f32,
    order: u32,

    fn at(self: *const Arc, index: u32) Geometry.Point {
        // An arc wraps around its contour at most once.
        const offset = @as(usize, self.start) + index;
        return self.points[if (offset < self.points.len) offset else offset - self.points.len];
    }

    fn stronger(a: *const Arc, b: *const Arc) bool {
        // Equal scores must keep their discovery order at the curve limit.
        if (a.score == b.score) return a.order < b.order;
        return a.score > b.score;
    }
};

fn contrast(grey: []const f32, width: usize, point: Geometry.Point) f32 {
    const height = grey.len / width;
    if (point[0] < 1 or point[1] < 1 or point[0] >= @as(f32, @floatFromInt(width)) - 1 or point[1] >= @as(f32, @floatFromInt(height)) - 1) return 0;
    const x: usize = @trunc(point[0]);
    const y: usize = @trunc(point[1]);
    const i = y * width + x;
    const dx = grey[i + 1] - grey[i - 1];
    const dy = grey[i + width] - grey[i - width];
    return @sqrt(dx * dx + dy * dy);
}

// Starting at a gap avoids splitting a visible arc at the contour seam.
fn gather(allocator: std.mem.Allocator, paths: *std.ArrayList(Arc), scanner: *const contours.Scanner, width: usize, grey: ?[]const f32) !void {
    for (scanner.rings.items) |*ring| {
        const points = ring.points(scanner);
        const fine = grey orelse {
            try paths.append(allocator, .{ .points = points, .start = 0, .len = @intCast(points.len), .closed = true, .score = ring.area, .order = @intCast(paths.items.len) });
            continue;
        };
        const gap = for (points, 0..) |point, i| {
            if (contrast(fine, width, point) < 7) break i;
        } else points.len;
        var len: u32 = 0;
        var score: f32 = 0;
        for (1..points.len + 2) |offset| {
            const i = (gap + offset) % points.len;
            const strength = if (offset > points.len) 0 else contrast(fine, width, points[i]);
            if (strength >= 7) {
                score += strength;
                len += 1;
                continue;
            }
            if (len >= 5) try paths.append(allocator, .{
                .points = points,
                .start = @intCast((i + points.len - len) % points.len),
                .len = len,
                .closed = len == points.len,
                .score = score,
                .order = @intCast(paths.items.len),
            });
            len = 0;
            score = 0;
        }
    }
    sort.heap(Arc, paths.items, Arc.stronger);
}

// Keep the simplification error below the smallest curve-fitting tolerance.
fn simplify(points: []Geometry.Point, first: usize, last: usize, depth: u8) usize {
    if (last <= first + 1) return first + 1;
    const origin: Geometry.Vector = points[first];
    const segment = points[last] - origin;
    const squared_length = Geometry.dot(segment, segment);
    const norm = if (squared_length < 1e-15) 1e-15 else squared_length;
    var peak: f32 = 0.055 * 0.055;
    var split = first;
    for (first + 1..last) |i| {
        const offset = points[i] - origin;
        const t = colors.clampFinite(Geometry.dot(offset, segment) / norm, 0, 1);
        const delta = offset - segment * @as(Geometry.Vector, @splat(t));
        const error2 = Geometry.dot(delta, delta);
        if (error2 > peak) {
            split = i;
            peak = error2;
        }
    }
    if (split == first) return first + 1;
    if (depth >= 32) split = (first + last) / 2;
    const mid = simplify(points, first, split, depth + 1);
    const end = simplify(points, split, last, depth + 1);
    std.mem.copyForwards(Geometry.Point, points[mid..][0 .. end - split], points[split..end]);
    return mid + end - split;
}

fn length(point: Geometry.Vector) f32 {
    return @sqrt(Geometry.dot(point, point));
}

const Phase = std.math.Complex(f32);

const Harmonic = struct {
    cosine: Geometry.Point,
    sine: Geometry.Point,
    peak: ErrorPeak,

    const empty: Harmonic = .{ .cosine = @splat(0), .sine = @splat(0), .peak = .empty };
};
const Series = struct {
    origin: Geometry.Point,
    drift: Geometry.Point,
    closed: bool,
    harmonics: []Harmonic,
    perimeter: f32,

    fn evaluate(self: *const Series, t: f32) Geometry.Vector {
        const angle = std.math.pi * (if (self.closed) @as(f32, 2) else 1) * t;
        const rotation: Phase = .{ .re = @cos(angle), .im = @sin(angle) };
        var phase = rotation;
        var result = self.origin + self.drift * @as(Geometry.Vector, @splat(t));
        for (self.harmonics) |*harmonic| {
            result += harmonic.cosine * @as(Geometry.Vector, @splat(phase.re)) + harmonic.sine * @as(Geometry.Vector, @splat(phase.im));
            phase = rotation.mul(phase);
        }
        return result;
    }
};

// Integrating twice reduces the fit to jumps in tangent. Subtracting endpoint drift
// keeps open arcs from acquiring a closing stroke.
fn fit(arc: *const Arc, center: Geometry.Point, scale: Geometry.Point, terms: []Harmonic) ?Series {
    const segments = arc.len - @intFromBool(!arc.closed);
    var perimeter: f32 = 0.0;
    var midpoint: Geometry.Vector = @splat(0);
    var previous: Geometry.Vector = @splat(0);
    for (0..segments) |i| {
        const start: Geometry.Vector = arc.at(@intCast(i));
        const end: Geometry.Vector = arc.at(@intCast(i + 1));
        const segment_length = length(end - start);
        if (segment_length < 1e-9) continue;
        perimeter += segment_length;
        midpoint += (start + end) * @as(Geometry.Vector, @splat(segment_length * 0.5));
        previous = (end - start) / @as(Geometry.Vector, @splat(segment_length));
    }
    if (perimeter < 1e-9) return null;
    const origin: Geometry.Vector = if (arc.closed) midpoint / @as(Geometry.Vector, @splat(perimeter)) else arc.at(0);
    const offset = @round((origin - center) * scale);
    const drift: Geometry.Vector = if (arc.closed) @splat(0) else @round((@as(Geometry.Vector, arc.at(segments)) - center) * scale) - offset;
    const frequency: f32 = if (arc.closed) 2 * std.math.pi else std.math.pi;
    @memset(terms, .empty);
    var distance: f32 = 0;
    for (0..segments) |i| {
        const delta = @as(Geometry.Vector, arc.at(@intCast(i + 1))) - arc.at(@intCast(i));
        const segment_length = length(delta);
        if (segment_length < 1e-9) continue;
        const tangent = delta / @as(Geometry.Vector, @splat(segment_length));
        const jump = tangent - previous;
        previous = tangent;
        const angle = frequency * distance / perimeter;
        distance += segment_length;
        if (!arc.closed and angle == 0) continue;
        const rotation: Phase = .{ .re = @cos(angle), .im = @sin(angle) };
        var phase = rotation;
        for (terms) |*term| {
            if (arc.closed) term.cosine = @as(Geometry.Vector, term.cosine) + jump * @as(Geometry.Vector, @splat(phase.re));
            term.sine = @as(Geometry.Vector, term.sine) + jump * @as(Geometry.Vector, @splat(phase.im));
            phase = rotation.mul(phase);
        }
    }
    for (terms, 1..) |*term, k| {
        const omega = frequency * @as(f32, @floatFromInt(k));
        const factor = scale * @as(Geometry.Vector, @splat(-2 * perimeter / (omega * omega)));
        term.cosine = @as(Geometry.Vector, @round(term.cosine * factor));
        term.sine = @as(Geometry.Vector, @round(term.sine * factor));
    }
    return .{ .origin = offset, .drift = drift, .closed = arc.closed, .harmonics = terms, .perimeter = perimeter };
}

const ErrorPeak = struct {
    squared: f32,
    index: u32,

    const empty: ErrorPeak = .{ .squared = 0, .index = 0 };
};

const Piece = struct {
    arc: Arc,
    series: Series,
    peak: ErrorPeak,
};

// Measure rounded coefficients so the selected order matches the exported curve.
fn measure(arc: *const Arc, center: Geometry.Point, scale: Geometry.Point, terms: []Harmonic, limit: f32) ?Piece {
    var series = fit(arc, center, scale, terms) orelse return null;
    var distance: f32 = 0;
    for (0..arc.len) |i| {
        const point: Geometry.Vector = arc.at(@intCast(i));
        if (i > 0) distance += length(point - arc.at(@intCast(i - 1)));
        const t = distance / series.perimeter;
        const angle = std.math.pi * (if (arc.closed) @as(f32, 2) else 1) * t;
        const rotation: Phase = .{ .re = @cos(angle), .im = @sin(angle) };
        var phase = rotation;
        var delta = series.origin + series.drift * @as(Geometry.Vector, @splat(t)) - (point - center) * scale;
        for (terms) |*term| {
            delta += term.cosine * @as(Geometry.Vector, @splat(phase.re)) + term.sine * @as(Geometry.Vector, @splat(phase.im));
            const squared = Geometry.dot(delta, delta);
            if (squared > term.peak.squared) term.peak = .{ .squared = squared, .index = @intCast(i) };
            phase = rotation.mul(phase);
        }
    }
    for (terms, 1..) |*term, k| {
        if (term.peak.squared > limit and k < terms.len) continue;
        series.harmonics = terms[0..k];
        return .{ .arc = arc.*, .series = series, .peak = term.peak };
    }
    unreachable;
}

// Desmos pads every piece to the same order. Limit the combined coefficient count.
fn approximate(arc: *const Arc, center: Geometry.Point, scale: Geometry.Point, pieces: []Piece, scratch: []Harmonic) []Piece {
    const order = scratch.len / pieces.len;
    const order_float: f32 = @floatFromInt(order);
    const tolerance = scale[0] * @max(0.18, 512 / (order_float * order_float));
    const limit = tolerance * tolerance;
    pieces[0] = measure(arc, center, scale, scratch[0..order], limit) orelse return pieces[0..0];
    if (order < 4 or pieces[0].peak.squared <= limit) return pieces[0..1];

    // Opening at a sharp tip pins that point exactly.
    if (arc.closed) {
        var loop = arc.*;
        loop.start = @intCast((arc.start + pieces[0].peak.index) % arc.points.len);
        loop.len += 1;
        loop.closed = false;
        pieces[0] = measure(&loop, center, scale, scratch[0..order], limit) orelse unreachable;
    }

    var count: u8 = 1;
    while (count < pieces.len) {
        var worst: ?u8 = null;
        var error_bound = limit;
        for (pieces[0..count], 0..) |*piece, j| {
            if (piece.peak.squared <= error_bound or piece.peak.index == 0 or piece.peak.index + 1 >= piece.arc.len) continue;
            worst = @intCast(j);
            error_bound = piece.peak.squared;
        }
        const i = worst orelse break;
        const split = pieces[i].peak.index;
        var left = pieces[i].arc;
        var right = left;
        left.len = split + 1;
        right.start = @intCast((@as(usize, right.start) + split) % right.points.len);
        right.len -= split;
        std.mem.copyBackwards(Piece, pieces[i + 2 .. count + 1], pieces[i + 1 .. count]);
        count += 1;
        // The cap only shrinks, so earlier prefix errors remain valid.
        const cap = @min(order, 16 * order / count);
        pieces[i] = measure(&left, center, scale, pieces[i].series.harmonics[0..cap], limit) orelse unreachable;
        pieces[i + 1] = measure(&right, center, scale, scratch[(count - 1) * order ..][0..cap], limit) orelse unreachable;
        for (pieces[0..count]) |*part| {
            if (part.series.harmonics.len <= cap) continue;
            part.series.harmonics.len = cap;
            part.peak = part.series.harmonics[cap - 1].peak;
        }
    }
    return pieces[0..count];
}

// A negative piece count signals endpoint drift to the Desmos decoder.
fn coefficients(allocator: std.mem.Allocator, out: *Geometry, pieces: []const Piece) !void {
    const piece_count: i32 = @intCast(pieces.len);
    try out.addWords(allocator, &.{if (pieces[0].series.closed) piece_count else -piece_count});
    for (pieces) |*part| {
        try out.addWords(allocator, &.{ @trunc(part.series.origin[0]), @trunc(part.series.origin[1]), @trunc(part.series.drift[0]), @trunc(part.series.drift[1]), @intCast(part.series.harmonics.len) });
        for (part.series.harmonics) |*harmonic| try out.addWords(allocator, &.{
            @trunc(harmonic.cosine[0]), @trunc(harmonic.cosine[1]),
            @trunc(harmonic.sine[0]),   @trunc(harmonic.sine[1]),
        });
    }
}

fn plot(allocator: std.mem.Allocator, out: *Geometry, series: *const Series, first: bool) !void {
    // Linear interpolation error is bounded by max |p''| / (8 n²).
    var bound: f32 = 0;
    for (series.harmonics, 1..) |*harmonic, k| {
        const omega = std.math.pi * @as(f32, @floatFromInt(if (series.closed) k * 2 else k));
        bound += (length(harmonic.cosine) + length(harmonic.sine)) * omega * omega;
    }
    const max_samples = 4096;
    const min_samples = 8;
    const interpolation_error = 1.5;
    const samples: u13 = @trunc(@min(max_samples, @max(min_samples, @ceil(@sqrt(bound / (8 * interpolation_error))))));
    for (@intFromBool(!first)..samples + @intFromBool(!series.closed)) |i| {
        const point = series.evaluate(@as(f32, @floatFromInt(i)) / @as(f32, @floatFromInt(samples)));
        try out.addWords(allocator, &.{ @round(point[0]), @round(-point[1]) });
    }
}

pub const Workspace = struct {
    arcs: std.ArrayList(Arc),
    samples: std.ArrayList(Geometry.Point),
    pieces: Scratch,
    field: Scratch,

    pub const empty: Workspace = .{
        .arcs = .empty,
        .samples = .empty,
        .pieces = .empty,
        .field = .empty,
    };

    pub fn deinit(self: *Workspace, allocator: std.mem.Allocator) void {
        self.arcs.deinit(allocator);
        self.samples.deinit(allocator);
        self.pieces.deinit(allocator);
        self.field.deinit(allocator);
    }
};

pub fn trace(allocator: std.mem.Allocator, out: *Geometry, pixels: []const u32, width: usize, options: Options) !CurveCount {
    if (width == 0 or pixels.len == 0 or pixels.len % width != 0 or options.terms == 0 or options.terms > max_terms or options.curves == 0 or options.curves > max_curves) return error.BadSize;
    const height = @divExact(pixels.len, width);
    try out.scanner.prepare(allocator, width, height);
    const workspace = out.workspace(allocator, .fourier);
    const fine = if (options.silhouette) null else try workspace.field.get(allocator, f32, pixels.len);
    if (fine) |grey| {
        const interior = out.scanner.grid.items[out.scanner.stride + 1 ..];
        try vector.edges(allocator, &out.scanner.scratch, pixels, width, grey, interior, out.scanner.stride);
    } else {
        const opacity = vector.hasTransparent(pixels, 128);
        for (0..height) |y| {
            const row = pixels[y * width ..][0..width];
            if (opacity) vector.intensity(row, out.scanner.row(y), .opacity) else vector.intensity(row, out.scanner.row(y), .silhouette);
        }
    }
    _ = try contours.trace(allocator, &out.scanner, if (options.silhouette) 127.5 else 0.001);
    workspace.arcs.clearRetainingCapacity();
    try gather(allocator, &workspace.arcs, &out.scanner, width, fine);
    const size: Geometry.Vector = @floatFromInt(@Vector(2, usize){ width, pixels.len / width });
    const unit = @min(16000 / size[0], 10000 / size[1]);
    const scale: Geometry.Vector = .{ unit, -unit };
    const center = size * @as(Geometry.Vector, @splat(0.5));
    const pieces = try workspace.pieces.get(allocator, Piece, 2 * @as(usize, options.terms));
    // The arcs reference scanner points, so the coefficients can overwrite the fine field.
    const terms = try workspace.field.get(allocator, Harmonic, options.terms * pieces.len);
    var count: CurveCount = 0;
    for (workspace.arcs.items) |*path| {
        var simplified: Arc = undefined;
        const arc = if (path.len > 12) reduced: {
            try workspace.samples.resize(allocator, path.len);
            for (workspace.samples.items, 0..) |*point, i| point.* = path.at(@intCast(i));
            const end = simplify(workspace.samples.items, 0, path.len - 1, 0);
            workspace.samples.items[end] = workspace.samples.items[path.len - 1];
            simplified = .{ .points = workspace.samples.items[0 .. end + 1], .len = @intCast(end + 1), .start = 0, .closed = path.closed, .score = path.score, .order = path.order };
            break :reduced &simplified;
        } else path;
        const parts = approximate(arc, center, scale, pieces, terms);
        if (parts.len == 0) continue;
        try coefficients(allocator, out, parts);
        const start = try out.beginWords(allocator);
        for (parts, 0..) |*part, i| try plot(allocator, out, &part.series, i == 0);
        out.endWords(start);
        count += 1;
        if (count == options.curves) break;
    }
    return count;
}

test "one harmonic recovers a circle with the correct orientation" {
    var points: [128]Geometry.Point = undefined;
    for (&points, 0..) |*point, i| {
        const angle = 2 * std.math.pi * @as(f32, @floatFromInt(i)) / 128;
        point.* = .{ 4 + @cos(angle), 3 + @sin(angle) };
    }
    var terms: [1]Harmonic = undefined;
    const series = fit(&.{ .points = &points, .start = 0, .len = points.len, .closed = true, .score = 1, .order = 0 }, .{ 4, 3 }, .{ 1000, -1000 }, &terms).?;
    try std.testing.expect(length(series.evaluate(0) - Geometry.Vector{ 1000, 0 }) <= 1);
    try std.testing.expect(length(series.evaluate(0.25) - Geometry.Vector{ 0, -1000 }) <= 1);
    try std.testing.expectEqual(@round(series.evaluate(0)), @round(series.evaluate(1)));
}

test "open arc endpoints stay fixed and additional harmonics reduce corner error" {
    const points: [4]Geometry.Point = .{ .{ 0, 0 }, .{ 10, 10 }, .{ 10, 10 }, .{ 20, 0 } };
    const arc: Arc = .{ .points = &points, .start = 0, .len = points.len, .closed = false, .score = 1, .order = 0 };
    var terms: [16]Harmonic = undefined;
    const first = fit(&arc, .{ 0, 0 }, .{ 100, -100 }, terms[0..1]).?;
    const error1 = length(first.evaluate(0.5) - Geometry.Vector{ 1000, -1000 });
    const series = fit(&arc, .{ 0, 0 }, .{ 100, -100 }, &terms).?;
    try std.testing.expectEqual(@as(Geometry.Vector, @splat(0)), @round(series.evaluate(0)));
    try std.testing.expectEqual(Geometry.Vector{ 2000, 0 }, @round(series.evaluate(1)));
    try std.testing.expect(length(series.evaluate(0.5) - Geometry.Vector{ 1000, -1000 }) < error1);
}

test "sharp turns are pinned and a split loop stays closed after rounding" {
    const points: [7]Geometry.Point = .{
        .{ 0, 0 }, .{ 200, 0 }, .{ 200, 100 }, .{ 160, 10 }, .{ 100, 150 }, .{ 40, 10 }, .{ 0, 100 },
    };
    const arc: Arc = .{ .points = &points, .start = 2, .len = points.len, .closed = true, .score = 1, .order = 0 };
    const scale: Geometry.Vector = .{ 13.317, -13.317 };
    const center: Geometry.Point = .{ 100, 75 };
    var parts: [64]Piece = undefined;
    var terms: [32 * 64]Harmonic = undefined;
    const result = approximate(&arc, center, scale, &parts, &terms);
    try std.testing.expect(result.len > 1);
    var end = result[result.len - 1].series.evaluate(1);
    var edges: usize = 0;
    for (result) |*part| {
        try std.testing.expectEqual(@round(end), @round(part.series.evaluate(0)));
        try std.testing.expect(@sqrt(part.peak.squared) / scale[0] <= 0.5);
        end = part.series.evaluate(1);
        edges += part.arc.len - 1;
    }
    try std.testing.expectEqual(points.len, edges);
}

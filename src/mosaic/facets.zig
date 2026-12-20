const colors = @import("../color.zig");
const std = @import("std");
const Geometry = @import("../Geometry.zig");
const art = @import("../art_image.zig");
const Scratch = @import("../Scratch.zig");

const Edge = [2]u32;
const Face = [3]u32;
const Triangle = struct {
    ids: Face,
    center: Geometry.Point,
    radius2: f32,
};

fn earlier(_: void, a: Geometry.Point, b: Geometry.Point) bool {
    return a[0] < b[0] or (a[0] == b[0] and a[1] < b[1]);
}

fn triangle(points: []const Geometry.Point, i: u32, j: u32, k: u32) ?Triangle {
    const start: Geometry.Vector = points[i];
    const u = points[j] - start;
    const v = points[k] - start;
    const det = 2 * (u[0] * v[1] - u[1] * v[0]);
    if (@abs(det) < 1e-10) return null;
    const a = Geometry.dot(u, u) / det;
    const b = Geometry.dot(v, v) / det;
    const center_offset: Geometry.Vector = .{ a * v[1] - b * u[1], b * u[0] - a * v[0] };
    return .{ .ids = .{ i, j, k }, .center = start + center_offset, .radius2 = Geometry.dot(center_offset, center_offset) };
}

pub const Workspace = struct {
    active: std.ArrayList(Triangle),
    edges: std.ArrayList(Edge),
    faces: std.ArrayList(Face),
    points: Scratch,
    cdf: Scratch,

    pub const empty: Workspace = .{
        .active = .empty,
        .edges = .empty,
        .faces = .empty,
        .points = .empty,
        .cdf = .empty,
    };

    pub fn deinit(self: *Workspace, allocator: std.mem.Allocator) void {
        self.active.deinit(allocator);
        self.edges.deinit(allocator);
        self.faces.deinit(allocator);
        self.points.deinit(allocator);
        self.cdf.deinit(allocator);
    }
};

fn triangulate(allocator: std.mem.Allocator, workspace: *Workspace, points: []Geometry.Point, point_count: u32) ![]Face {
    std.sort.pdq(Geometry.Point, points[0..point_count], {}, earlier);
    workspace.active.clearRetainingCapacity();
    workspace.faces.clearRetainingCapacity();
    // A planar triangulation has fewer than two bounded faces per site.
    try workspace.faces.ensureTotalCapacityPrecise(allocator, 2 * @as(usize, point_count));
    try workspace.active.append(allocator, triangle(points, point_count, point_count + 1, point_count + 2).?);
    for (points[0..point_count], 0..) |point, k| {
        if (k > 0 and @reduce(.And, @as(Geometry.Vector, points[k - 1]) == point)) continue;
        workspace.edges.clearRetainingCapacity();
        var i: usize = 0;
        while (i < workspace.active.items.len) {
            const face = &workspace.active.items[i];
            const delta = point - @as(Geometry.Vector, face.center);
            // The sorted sweep cannot re-enter this circumcircle.
            if (delta[0] > 0 and delta[0] * delta[0] > face.radius2) {
                if (@max(face.ids[0], face.ids[1], face.ids[2]) < point_count) try workspace.faces.append(allocator, face.ids);
            } else if (Geometry.dot(delta, delta) <= face.radius2) {
                for (face.ids, 0..) |vertex_a, side| {
                    const vertex_b = face.ids[(side + 1) % 3];
                    const edge: Edge = .{ @min(vertex_a, vertex_b), @max(vertex_a, vertex_b) };
                    for (workspace.edges.items, 0..) |other, index| {
                        if (edge[0] == other[0] and edge[1] == other[1]) {
                            _ = workspace.edges.swapRemove(index);
                            break;
                        }
                    } else try workspace.edges.append(allocator, edge);
                }
            } else {
                i += 1;
                continue;
            }
            _ = workspace.active.swapRemove(i);
        }
        for (workspace.edges.items) |edge| if (triangle(points, edge[0], edge[1], @intCast(k))) |face| try workspace.active.append(allocator, face);
    }
    for (workspace.active.items) |*face| if (@max(face.ids[0], face.ids[1], face.ids[2]) < point_count) try workspace.faces.append(allocator, face.ids);
    return workspace.faces.items;
}

fn sites(image: *const art.Image, points: []Geometry.Point, cdf: []f32) void {
    const point_count = points.len - 3;
    const image_width: f32 = @floatFromInt(image.width);
    const image_height: f32 = @floatFromInt(image.height);
    const extent = 64 * @max(image_width, image_height);
    points[point_count] = .{ -extent, -extent };
    points[point_count + 1] = .{ extent, -extent };
    points[point_count + 2] = .{ image_width * 0.5, extent };
    points[0] = .{ 0, 0 };
    points[1] = .{ image_width, 0 };
    points[2] = .{ image_width, image_height };
    points[3] = .{ 0, image_height };
    // Border samples prevent long triangles across empty margins.
    const step = @sqrt(image_width * image_height / @as(f32, @floatFromInt(point_count)));
    var at: usize = 4;
    for (0..2) |axis| {
        var t = step;
        while (t < (if (axis == 0) image_width else image_height) and at + 2 <= point_count / 3) : (t += step) {
            points[at] = if (axis == 0) .{ t, 0 } else .{ 0, t };
            points[at + 1] = if (axis == 0) .{ t, image_height } else .{ image_width, t };
            at += 2;
        }
    }
    var mass: f32 = 0;
    var correction: f32 = 0;
    for (image.data, 0..) |pixel, i| {
        const right = image.data[if (i % image.width + 1 < image.width) i + 1 else i];
        const down = image.data[if (i + image.width < image.data.len) i + image.width else i];
        const rgb: colors.Vector = pixel.toRGB();
        const dx = rgb - @as(colors.Vector, right.toRGB());
        const dy = rgb - @as(colors.Vector, down.toRGB());
        const contrast = @sqrt(@reduce(.Add, dx * dx + dy * dy));
        const boundary = (pixel.alpha != right.alpha) or (pixel.alpha != down.alpha);
        // Accumulate rounding error so small weights still affect large images.
        const weight: f32 = if (boundary) 160 else if (pixel.alpha == 0) 0.2 else 5 + (if (contrast < 220) contrast else 220);
        const adjusted = weight - correction;
        const next_mass = mass + adjusted;
        correction = (next_mass - mass) - adjusted;
        mass = next_mass;
        cdf[i] = mass;
    }
    var random: art.Random = .init;
    var cursor: usize = 0;
    for (points[at..point_count], 0..) |*point, i| {
        const target = mass * (@as(f32, @floatFromInt(i)) + random.unit()) / @as(f32, @floatFromInt(point_count - at));
        while (cursor + 1 < cdf.len and cdf[cursor] < target) cursor += 1;
        point.* = .{ @as(f32, @floatFromInt(cursor % image.width)) + random.unit(), @as(f32, @floatFromInt(cursor / image.width)) + random.unit() };
    }
}

fn shade(image: *const art.Image, vertices: []const Geometry.Point, variant: u2) u32 {
    var center: Geometry.Vector = @splat(0);
    for (vertices) |vertex| center += vertex;
    center = Geometry.scaled(center, 1 / @as(f32, @floatFromInt(vertices.len)));
    var sum: colors.Vector = @splat(0);
    var total: f32 = 0;
    for (vertices, 0..) |vertex, i| {
        const next_vertex: Geometry.Vector = vertices[(i + 1) % vertices.len];
        for ([_]Geometry.Point{ center, Geometry.scaled(vertex + next_vertex + center, 1.0 / 3.0), Geometry.scaled(vertex, 0.7) + Geometry.scaled(center, 0.3) }) |sample_point| {
            const pixel = image.sample(sample_point[0], sample_point[1]);
            const weight: f32 = @floatFromInt(pixel.alpha);
            sum += @as(colors.Vector, pixel.toRGB()) * @as(colors.Vector, @splat(weight));
            total += weight;
        }
    }
    const average = sum / @as(colors.Vector, @splat(@max(1, total)));
    const brightness = colors.luminance(average);
    return colors.rgbToHex(switch (variant) {
        1 => colors.mix(@splat(brightness), average, 1.65),
        2 => if (brightness < 135) colors.mix(.{ 12, 26, 63 }, .{ 24, 139, 148 }, brightness / 135) else colors.mix(.{ 24, 139, 148 }, .{ 255, 242, 181 }, (brightness - 135) / 120),
        else => average,
    });
}

pub fn mesh(allocator: std.mem.Allocator, out: *Geometry, image: *const art.Image, requested_points: u32, variant: u2) !usize {
    const point_count: u32 = @max(4, requested_points);
    if (point_count > std.math.maxInt(u32) - 2) return error.TooManyPoints;
    if (point_count > std.math.maxInt(usize) / @sizeOf(Geometry.Point) - 3) return error.OutOfMemory;
    const workspace = out.workspace(allocator, .poly);
    const points = try workspace.points.get(allocator, Geometry.Point, @as(usize, point_count) + 3);
    const cdf = try workspace.cdf.get(allocator, f32, image.data.len);
    sites(image, points, cdf);
    const triangles = try triangulate(allocator, workspace, points, point_count);
    for (triangles) |*face| {
        const vertices: [3]Geometry.Point = .{ points[face[0]], points[face[1]], points[face[2]] };
        const color = shade(image, &vertices, variant);
        try out.addWords(allocator, &.{@intCast(color)});
        for (vertices) |vertex| try out.addWords(allocator, &.{ @round(vertex[0] * 10), @round(vertex[1] * 10) });
    }
    return triangles.len;
}

test "Delaunay faces cover a rectangle once without degenerate triangles" {
    var points: [10]Geometry.Point = .{ .{ 0, 0 }, .{ 0, 6 }, .{ 10, 6 }, .{ 10, 0 }, .{ 2.1, 2.4 }, .{ 4.8, 1.1 }, .{ 2.1, 2.4 }, .{ -1000, -1000 }, .{ 1000, -1000 }, .{ 5, 1000 } };
    var workspace: Workspace = .empty;
    defer workspace.deinit(std.testing.allocator);
    const faces = try triangulate(std.testing.allocator, &workspace, &points, 7);
    var total: f32 = 0;
    for (faces) |*face| {
        const origin: Geometry.Vector = points[face[0]];
        const u = points[face[1]] - origin;
        const v = points[face[2]] - origin;
        const area = @abs(u[0] * v[1] - u[1] * v[0]) * 0.5;
        try std.testing.expect(area > 0);
        total += area;
    }
    try std.testing.expectApproxEqRel(@as(f32, 60), total, 1e-6);
}

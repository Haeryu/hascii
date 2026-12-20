const std = @import("std");
const sort = @import("sort.zig");
const vector = @import("vector.zig");
const Geometry = @import("Geometry.zig");
const bezier = @import("bezier.zig");
const colors = @import("color.zig");

const no_ring = std.math.maxInt(u32);

pub const Ring = struct {
    start: u32,
    len: u32,
    area: f32,
    lower: Geometry.Point,
    upper: Geometry.Point,
    hole: bool,
    last_hole: u32,
    next_hole: u32,

    pub fn points(self: *const Ring, scanner: *const Scanner) []Geometry.Point {
        return scanner.path.items[self.start..][0..self.len];
    }

    fn larger(a: *const Ring, b: *const Ring) bool {
        if (a.area == b.area) return a.start < b.start;
        return a.area > b.area;
    }

    fn contains(self: *const Ring, other: *const Ring, scanner: *const Scanner) bool {
        if (@reduce(.Or, @as(Geometry.Vector, other.lower) < @as(Geometry.Vector, self.lower)) or @reduce(.Or, @as(Geometry.Vector, other.upper) > @as(Geometry.Vector, self.upper))) return false;
        const probe = other.points(scanner)[0];
        const vertices = self.points(scanner);
        var inside = false;
        var prev = vertices[vertices.len - 1];
        for (vertices) |vertex| {
            if ((vertex[1] > probe[1]) != (prev[1] > probe[1]) and probe[0] < (prev[0] - vertex[0]) * (probe[1] - vertex[1]) / (prev[1] - vertex[1]) + vertex[0]) inside = !inside;
            prev = vertex;
        }
        return inside;
    }

    fn write(self: *const Ring, allocator: std.mem.Allocator, out: *Geometry, tolerance: f32) !void {
        const vertices = self.points(&out.scanner);
        bezier.smooth(vertices, 0.13);
        try bezier.write(allocator, out, vertices, tolerance);
    }
};

fn area(points: []const Geometry.Point) f32 {
    // Subtract the origin to avoid cancellation far from the image origin.
    const origin: Geometry.Vector = points[0];
    var twice: f32 = 0;
    var previous: Geometry.Vector = @splat(0);
    for (points[1..]) |point| {
        const local = point - origin;
        twice += local[0] * previous[1] - previous[0] * local[1];
        previous = local;
    }
    return @abs(twice) * 0.5;
}

// Ring offsets survive growth of the shared point buffer.
pub const Scanner = struct {
    grid: std.ArrayList(f32),
    stride: u32,
    visited: std.DynamicBitSetUnmanaged,
    scratch: std.ArrayList(f32),
    path: std.ArrayList(Geometry.Point),
    rings: std.ArrayList(Ring),
    cursor: u32,
    area: f32,

    pub const empty: Scanner = .{
        .grid = .empty,
        .stride = 0,
        .visited = .{},
        .scratch = .empty,
        .path = .empty,
        .rings = .empty,
        .cursor = 0,
        .area = 0,
    };

    pub fn prepare(self: *Scanner, allocator: std.mem.Allocator, width: usize, height: usize) !void {
        if (width == 0 or height == 0) return error.BadSize;
        const stride = try std.math.add(usize, width, 2);
        const length = try std.math.mul(usize, stride, try std.math.add(usize, height, 2));
        // Ring offsets are 32-bit and each cell may contribute four edges.
        if (length > std.math.maxInt(u32) / 4) return error.ImageTooLarge;
        if (length > self.visited.bit_length) try self.visited.resize(allocator, length, false);

        self.grid.clearRetainingCapacity();
        try self.grid.ensureTotalCapacityPrecise(allocator, length);
        const grid = self.grid.addManyAsSliceAssumeCapacity(length);

        self.stride = @intCast(stride);
        self.rewind();
        @memset(grid[0..stride], 0);
        @memset(grid[length - stride ..], 0);
        for (1..height + 1) |y| {
            grid[y * stride] = 0;
            grid[(y + 1) * stride - 1] = 0;
        }
    }

    pub fn lines(self: *Scanner, allocator: std.mem.Allocator, pixels: []const u32, width: usize) !void {
        if (width == 0 or pixels.len % width != 0) return error.BadSize;
        const height = @divExact(pixels.len, width);
        try self.prepare(allocator, width, height);

        const size = vector.lineScratchSize(width, height);

        self.scratch.clearRetainingCapacity();
        try self.scratch.ensureTotalCapacityPrecise(allocator, size);
        const scratch = self.scratch.addManyAsSliceAssumeCapacity(size);

        for (0..height) |y| vector.lineRow(pixels, y, self.row(y), scratch);
    }

    pub fn deinit(self: *Scanner, allocator: std.mem.Allocator) void {
        self.scratch.deinit(allocator);
        self.rings.deinit(allocator);
        self.path.deinit(allocator);
        self.visited.deinit(allocator);
        self.grid.deinit(allocator);

        self.* = undefined;
    }

    pub fn row(self: *Scanner, y: usize) []f32 {
        return self.grid.items[(y + 1) * self.stride + 1 ..][0 .. self.stride - 2];
    }

    pub fn load(self: *Scanner, allocator: std.mem.Allocator, field: []const f32, width: usize) !void {
        if (width == 0 or field.len % width != 0) return error.BadSize;
        const height = @divExact(field.len, width);
        try self.prepare(allocator, width, height);
        for (0..height) |y| @memcpy(self.row(y), field[y * width ..][0..width]);
    }

    pub fn rewind(self: *Scanner) void {
        self.cursor = 0;
        self.path.clearRetainingCapacity();
        self.rings.clearRetainingCapacity();
        self.visited.unsetAll();
    }

    pub fn next(self: *Scanner, allocator: std.mem.Allocator, level: f32) !?[]Geometry.Point {
        self.path.clearRetainingCapacity();
        return self.appendPath(allocator, level);
    }

    // Every closed loop crosses a horizontal edge, so tracking those alone is sufficient.
    fn appendPath(self: *Scanner, allocator: std.mem.Allocator, level: f32) !?[]Geometry.Point {
        const begin = self.path.items.len;
        const cutoff: @Vector(4, f32) = @splat(level);
        var start = self.cursor;
        while (start < self.grid.items.len - 2 * self.stride) : (start += 1) {
            const lower = start + self.stride;
            if (lower + 4 < self.grid.items.len) {
                const left: @Vector(4, f32) = self.grid.items[lower..][0..4].*;
                const right: @Vector(4, f32) = self.grid.items[lower + 1 ..][0..4].*;
                if (!@reduce(.Or, (left > cutoff) != (right > cutoff))) {
                    start += 3;
                    continue;
                }
            }
            if ((self.grid.items[lower] > level) == (self.grid.items[lower + 1] > level) or self.visited.isSet(lower)) continue;
            // Saddles enter the loop in reverse order.
            const saddle = (self.grid.items[start] > level) != (self.grid.items[start + 1] > level);
            const first: u2 = 1 + @as(u2, @intFromBool(saddle));
            var side = first;
            var i = start;
            self.path.shrinkRetainingCapacity(begin);
            while (true) {
                const top_left = self.grid.items[i] - level;
                const top_right = self.grid.items[i + 1] - level;
                const bottom_right = self.grid.items[i + self.stride + 1] - level;
                const bottom_left = self.grid.items[i + self.stride] - level;
                const px = @as(f32, @floatFromInt(i % self.stride)) - 0.5;
                const py = @as(f32, @floatFromInt(i / self.stride)) - 0.5;
                const point: Geometry.Point = switch (side) {
                    0 => .{ px + top_left / (top_left - top_right), py },
                    1 => .{ px + 1, py + top_right / (top_right - bottom_right) },
                    2 => .{ px + bottom_left / (bottom_left - bottom_right), py + 1 },
                    3 => .{ px, py + top_left / (top_left - bottom_left) },
                };
                try self.path.append(allocator, point);
                const mask = @as(u4, @intFromBool((top_left > 0) != (top_right > 0))) |
                    (@as(u4, @intFromBool((top_right > 0) != (bottom_right > 0))) << 1) |
                    (@as(u4, @intFromBool((bottom_right > 0) != (bottom_left > 0))) << 2) |
                    (@as(u4, @intFromBool((bottom_left > 0) != (top_left > 0))) << 3);
                const exit: u2 = if (mask == 0b1111) saddle_exit: {
                    const turn: u2 = if (top_left * bottom_right > top_right * bottom_left) 1 else 3;
                    break :saddle_exit side ^ turn;
                } else @intCast(@ctz(mask ^ (@as(u4, 1) << side)));
                if (side == 2 or exit == 2) self.visited.set(i + self.stride);
                i = switch (exit) {
                    0 => i - self.stride,
                    1 => i + 1,
                    2 => i + self.stride,
                    3 => i - 1,
                };
                side = exit ^ 2;
                if (i == start and side == first) break;
            }
            const points = self.path.items[begin..];
            if (points.len < 6 or area(points) <= 1.9) continue;
            bezier.smooth(points, 0.18);
            const size = area(points);
            if (size <= 2.75) continue;
            self.area = size;
            self.cursor = start + 1;
            return points;
        }
        self.path.shrinkRetainingCapacity(begin);
        return null;
    }
};

pub fn trace(allocator: std.mem.Allocator, scanner: *Scanner, level: f32) ![]Ring {
    while (try scanner.appendPath(allocator, level)) |vertices| {
        var low: Geometry.Vector = vertices[0];
        var high: Geometry.Vector = low;
        for (vertices) |vertex| {
            low = @select(f32, vertex < low, vertex, low);
            high = @select(f32, vertex > high, vertex, high);
        }
        try scanner.rings.append(allocator, .{
            .start = @intCast(scanner.path.items.len - vertices.len),
            .len = @intCast(vertices.len),
            .area = scanner.area,
            .lower = low,
            .upper = high,
            .hole = false,
            .last_hole = no_ring,
            .next_hole = no_ring,
        });
    }
    return scanner.rings.items;
}

fn strokeColor(points: []const Geometry.Point, scanner: *const Scanner, pixels: []const u32) ?u32 {
    const width = scanner.stride - 2;
    var total: colors.Vector = @splat(0);
    var weight: f32 = 0;
    const height = pixels.len / width;
    for (points) |vertex| {
        const x: usize = @trunc(@max(0, @floor(vertex[0]) + 1));
        const y: usize = @trunc(@max(0, @floor(vertex[1]) + 1));
        var best: f32 = 0;
        var sample: u32 = 0;
        for (y -| 2..@min(height, y + 1)) |sample_y| for (x -| 2..@min(width, x + 1)) |sample_x| {
            const value = scanner.grid.items[(sample_y + 1) * scanner.stride + sample_x + 1];
            if (value > best) {
                best = value;
                sample = pixels[sample_y * width + sample_x];
            }
        };
        const pixel: colors.RGBA = @fromBackingInt(sample);
        const color: colors.Vector = pixel.toRGB();
        total += color * @as(colors.Vector, @splat(best));
        weight += best;
    }
    if (weight == 0) return null;
    return colors.rgbToHex(total / @as(colors.Vector, @splat(weight)));
}

pub fn write(allocator: std.mem.Allocator, out: *Geometry, ink: ?[]const u32, level: f32, tolerance: f32) !usize {
    const rings = try trace(allocator, &out.scanner, level);
    sort.heap(Ring, rings, Ring.larger);
    // A hole and its parent must share one even-odd SVG path.
    for (rings, 0..) |*ring, i| {
        var j = i;
        while (j > 0) {
            j -= 1;
            const parent = &rings[j];
            if (!parent.contains(ring, &out.scanner)) continue;
            ring.hole = !parent.hole;
            if (ring.hole) {
                const child: u32 = @intCast(i);
                if (parent.last_hole != no_ring) rings[parent.last_hole].next_hole = child else parent.next_hole = child;
                parent.last_hole = child;
            }
            break;
        }
    }

    var written: usize = 0;
    for (rings) |*ring| {
        if (ring.hole) continue;
        const color = if (ink) |pixels| strokeColor(ring.points(&out.scanner), &out.scanner, pixels) else null;
        try out.addWords(allocator, &.{if (color) |rgb| @intCast(rgb) else -1});
        const start = try out.beginWords(allocator);
        try ring.write(allocator, out, tolerance);
        var next = ring.next_hole;
        while (next != no_ring) {
            const child = &rings[next];
            try child.write(allocator, out, tolerance);
            next = child.next_hole;
        }
        out.endWords(start);
        written += 1;
    }

    return written;
}

test "marching squares resolves both saddle orientations without crossing transparent gaps" {
    var field: [100]f32 = @splat(0);
    for (1..5) |y| for (1..5) |x| {
        field[y * 10 + x] = 1;
        field[(y + 4) * 10 + x + 4] = 1;
    };
    var scanner: Scanner = .empty;
    defer scanner.deinit(std.testing.allocator);
    try scanner.load(std.testing.allocator, &field, 10);
    const separate = try trace(std.testing.allocator, &scanner, 0.7);
    try std.testing.expectEqual(2, separate.len);
    scanner.rewind();
    const joined = try trace(std.testing.allocator, &scanner, 0.3);
    try std.testing.expectEqual(1, joined.len);
}

test "the SIMD scan and tail use the same strict threshold" {
    const pixels: [49]f32 = @splat(0.1);
    var scanner: Scanner = .empty;
    defer scanner.deinit(std.testing.allocator);
    try scanner.load(std.testing.allocator, &pixels, 7);
    try std.testing.expect(try scanner.next(std.testing.allocator, 0.1) == null);
    scanner.rewind();
    const rings = try trace(std.testing.allocator, &scanner, std.math.nextAfter(f32, 0.1, 0));
    try std.testing.expectEqual(1, rings.len);
}

test "scanner reuses storage after shrinking, changing aspect and refilling" {
    var tracker: std.testing.FailingAllocator = .init(std.testing.allocator, .{});
    const allocator = tracker.allocator();
    var scanner: Scanner = .empty;
    defer scanner.deinit(allocator);
    var pixels: [7 * 67]u32 = @splat(0xffffffff);
    for (19..50) |y| pixels[y * 7 + 3] = 0xff000000;
    try scanner.lines(allocator, &pixels, 7);
    const contour = (try scanner.next(allocator, 10)).?;
    const expected = try std.testing.allocator.dupe(Geometry.Point, contour);
    defer std.testing.allocator.free(expected);
    const allocations = tracker.allocations;
    try scanner.lines(allocator, pixels[0..9], 3);
    try std.testing.expect(try scanner.next(allocator, 10) == null);
    try scanner.lines(allocator, &pixels, 7);
    try std.testing.expectEqualSlices(Geometry.Point, expected, (try scanner.next(allocator, 10)).?);
    try std.testing.expectEqual(allocations, tracker.allocations);
    try std.testing.expectError(error.Overflow, scanner.prepare(allocator, std.math.maxInt(usize), 1));
    try std.testing.expectError(error.ImageTooLarge, scanner.prepare(allocator, 32768, 32768));
}

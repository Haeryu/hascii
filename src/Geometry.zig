const std = @import("std");
const svg = @import("svg/svg.zig");
const fourier = @import("fourier/fourier.zig");
const facets = @import("mosaic/facets.zig");
const contours = @import("contours.zig");
const Geometry = @This();

pub const Point = [2]f32;
pub const Vector = @Vector(2, f32);

pub fn scaled(point: Vector, k: f32) Vector {
    return point * @as(Vector, @splat(k));
}

// Round negative control points away from zero on ties, matching SVG export.
pub fn tenths(coords: @Vector(4, f32)) [4]i32 {
    const Values = @Vector(4, f32);
    const units = coords * @as(Values, @splat(10));
    const magnitude = @abs(units);
    const lower = @floor(magnitude);
    const rounded = @select(f32, magnitude - lower >= @as(Values, @splat(0.5)), lower + @as(Values, @splat(1)), lower);
    return @as(@Vector(4, i32), @trunc(@select(f32, units < @as(Values, @splat(0)), -rounded, rounded)));
}

pub fn dot(a: Vector, b: Vector) f32 {
    return @reduce(.Add, a * b);
}

const Work = union(enum) {
    empty,
    svg: svg.Workspace,
    fourier: fourier.Workspace,
    poly: facets.Workspace,
};

work: Work,
scanner: contours.Scanner,
lengths: std.ArrayList(f32),
words: std.ArrayList(i32),

pub const empty: Geometry = .{ .work = .empty, .scanner = .empty, .lengths = .empty, .words = .empty };

pub fn workspace(self: *Geometry, allocator: std.mem.Allocator, comptime mode: std.meta.Tag(Work)) *@FieldType(Work, @tagName(mode)) {
    if (self.work != mode) {
        self.releaseWorkspace(allocator);
        self.work = @unionInit(Work, @tagName(mode), .empty);
    }
    return &@field(self.work, @tagName(mode));
}

pub fn releaseWorkspace(self: *Geometry, allocator: std.mem.Allocator) void {
    switch (self.work) {
        .empty => return,
        inline else => |*buffers| buffers.deinit(allocator),
    }
    self.work = .empty;
}

pub fn deinit(self: *Geometry, allocator: std.mem.Allocator) void {
    self.releaseWorkspace(allocator);
    self.scanner.deinit(allocator);
    self.words.deinit(allocator);
    self.lengths.deinit(allocator);

    self.* = undefined;
}

pub fn addWords(self: *Geometry, allocator: std.mem.Allocator, words: []const i32) !void {
    try self.words.appendSlice(allocator, words);
}

// The JS decoder uses this length to skip whole sections.
pub fn beginWords(self: *Geometry, allocator: std.mem.Allocator) !usize {
    const length_index = self.words.items.len;
    try self.words.append(allocator, 0);
    return length_index;
}

pub fn endWords(self: *Geometry, length_index: usize) void {
    self.words.items[length_index] = @intCast(self.words.items.len - length_index - 1);
}

test "coordinate rounding preserves ties on either side of the canvas" {
    const values: @Vector(4, f32) = .{ -0.05, 0.05, -7.25, 12.75 };
    try std.testing.expectEqualSlices(i32, &.{ -1, 1, -73, 128 }, &tenths(values));
}

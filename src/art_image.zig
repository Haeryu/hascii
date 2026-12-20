const std = @import("std");
const Geometry = @import("Geometry.zig");
const vector = @import("vector.zig");
const bezier = @import("bezier.zig");
const colors = @import("color.zig");

pub const Image = struct {
    data: []const colors.RGBA,
    width: u16,
    height: u16,

    pub fn init(data: []const u32, width: usize) !Image {
        if (width == 0 or data.len == 0 or data.len % width != 0) return error.BadSize;
        const height = @divExact(data.len, width);
        if (width > std.math.maxInt(u16) or height > std.math.maxInt(u16)) return error.ImageTooLarge;
        return .{ .data = @ptrCast(data), .width = @intCast(width), .height = @intCast(height) };
    }

    pub fn sample(self: *const Image, x: f32, y: f32) colors.RGBA {
        const column: u16 = @trunc(colors.clampFinite(x, 0.0, @as(f32, @floatFromInt(self.width)) - 1.0));
        const row: u16 = @trunc(colors.clampFinite(y, 0.0, @as(f32, @floatFromInt(self.height)) - 1.0));
        return self.data[@as(usize, row) * self.width ..][0..self.width][column];
    }

    pub fn tone(self: *const Image, x: f32, y: f32) f32 {
        const pixel_rgba = self.sample(x, y);
        return if (pixel_rgba.alpha == 0) 1.0 else colors.luminance(pixel_rgba.toRGB()) / 255.0;
    }

    // Clip the whole drawing so shadows and strokes also respect transparent holes.
    pub fn clip(self: *const Image, allocator: std.mem.Allocator, out: *Geometry) !void {
        if (!vector.hasTransparent(@ptrCast(self.data), 1)) return out.addWords(allocator, &.{-1});

        try out.scanner.prepare(allocator, self.width, self.height);

        for (0..self.height) |y| {
            vector.intensity(@ptrCast(self.data[y * self.width ..][0..self.width]), out.scanner.row(y), .opacity);
        }

        _ = try loops(allocator, out, 0.5, 0.3);
    }

    pub fn outlines(self: *const Image, allocator: std.mem.Allocator, out: *Geometry, level: f32, tolerance: f32) !usize {
        try out.scanner.lines(allocator, @ptrCast(self.data), self.width);
        return loops(allocator, out, level, tolerance);
    }
};

pub fn loops(allocator: std.mem.Allocator, out: *Geometry, level: f32, tolerance: f32) !usize {
    const start = try out.beginWords(allocator);
    defer out.endWords(start);

    var count: usize = 0;
    while (try out.scanner.next(allocator, level)) |points| : (count += 1) {
        try bezier.write(allocator, out, points, tolerance);
    }
    return count;
}

// A fixed seed keeps previews and exports identical.
pub const Random = struct {
    state: u32,

    pub const init: Random = .{ .state = 0x65a21791 };

    pub fn unit(self: *Random) f32 {
        self.state ^= self.state << 13;
        self.state ^= self.state >> 17;
        self.state ^= self.state << 5;
        return @as(f32, @floatFromInt(self.state >> 8)) / std.math.maxInt(u24);
    }
};

test "image storage preserves RGBA bytes and widens row offsets before multiplication" {
    const data = try std.testing.allocator.alloc(u32, 3 * 32768);
    defer std.testing.allocator.free(data);
    @memset(data, 0);
    data[data.len - 1] = 0x78451234;
    const image: Image = try .init(data, 32768);
    const last = image.sample(40000, 2);
    try std.testing.expectEqual(@as(usize, 4), @sizeOf(colors.RGBA));
    try std.testing.expectEqualSlices(u8, &.{ 0x34, 0x12, 0x45, 0x78 }, &.{ last.red, last.green, last.blue, last.alpha });
    try std.testing.expectError(error.ImageTooLarge, Image.init(data, 1));
    try std.testing.expectError(error.ImageTooLarge, Image.init(data, data.len));
    try std.testing.expectError(error.BadSize, Image.init(data, 0));
    try std.testing.expectError(error.BadSize, Image.init(data[0..5], 2));
}

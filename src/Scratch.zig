const std = @import("std");
const Scratch = @This();

// Scratch contents expire on the next request, so growth never needs a copy.
bytes: []align(16) u8,

pub const empty: Scratch = .{ .bytes = &.{} };

pub fn get(self: *Scratch, allocator: std.mem.Allocator, comptime T: type, count: usize) ![]T {
    const size = try std.math.mul(usize, @sizeOf(T), count);
    if (size > self.bytes.len) {
        if (self.bytes.len != 0 and allocator.resize(self.bytes, size)) {
            self.bytes = self.bytes.ptr[0..size];
        } else {
            self.deinit(allocator);
            self.* = .empty;
            self.bytes = try allocator.alignedAlloc(u8, .@"16", size);
        }
    }
    return std.mem.bytesAsSlice(T, self.bytes[0..size]);
}

pub fn deinit(self: *Scratch, allocator: std.mem.Allocator) void {
    allocator.free(self.bytes);

    self.* = undefined;
}

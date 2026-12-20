const std = @import("std");
const cmap = @import("text/cmap.zig");

// Returned slices expire at the next upload or export on this instance.
var storage: []u32 = &.{};
pub var work: []u32 = &.{};
pub var result: std.ArrayList(u8) = .empty;

pub export fn workBuffer(words: u32) usize {
    if (words == 0 or words > std.math.maxInt(usize) / @sizeOf(u32)) return 0;
    // Offsets count from the logical end, even when edge tiles reuse a larger allocation.
    if (words > storage.len) {
        releaseWork();
        storage = std.heap.wasm_allocator.alloc(u32, words) catch return 0;
    }
    work = storage[0..words];
    return @intFromPtr(work.ptr);
}

pub fn releaseWork() void {
    std.heap.wasm_allocator.free(storage);
    storage = &.{};
    work = &.{};
}

pub fn clearResult() void {
    result.clearAndFree(std.heap.wasm_allocator);
}

pub export fn resultLength() usize {
    return result.items.len;
}

var metadata: [7]u32 = undefined;

pub fn scan(comptime woff: bool, length: usize) usize {
    const bytes = std.mem.sliceAsBytes(work);
    const upload = storage;
    storage = &.{};
    work = &.{};
    defer std.heap.wasm_allocator.free(upload);
    if (length > bytes.len) return 0;
    clearResult();
    const info = cmap.inspect(woff, std.heap.wasm_allocator, bytes[0..length]) catch return 0;
    storage = info.map;
    work = info.map;
    result = .fromOwnedSlice(info.family);
    metadata = .{ @intFromPtr(work.ptr), info.count, @intFromPtr(result.items.ptr), result.items.len, @intFromBool(info.unicode), info.weight, info.flags };
    return @intFromPtr(&metadata);
}

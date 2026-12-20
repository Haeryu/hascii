const std = @import("std");
const assets = @import("assets.zig");
const memory = @import("wasm_io.zig");

export fn readJar(length: usize) usize {
    defer memory.releaseWork();
    const input = std.mem.sliceAsBytes(memory.work);
    if (length > input.len) return 0;
    memory.clearResult();
    memory.result = .fromOwnedSlice(assets.unpack(std.heap.wasm_allocator, input[0..length]) catch return 0);
    return @intFromPtr(memory.result.items.ptr);
}

export fn scan(length: usize) usize {
    return memory.scan(true, length);
}

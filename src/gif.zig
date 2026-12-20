const std = @import("std");
const pixel = @import("pixel.zig");
const colors = @import("color.zig");

const dictionary_size = 1 << 12;
const DictionaryContext = struct {
    // Keep both the table index and high fingerprint bits mixed without a wide multiply on wasm32.
    pub fn hash(_: DictionaryContext, key: u32) u64 {
        const bits = std.hash.int(key);
        return (@as(u64, bits) << 32) | bits;
    }

    pub fn eql(_: DictionaryContext, left: u32, right: u32) bool {
        return left == right;
    }
};

pub const Dictionary = std.HashMapUnmanaged(u32, u16, DictionaryContext, std.hash_map.default_max_load_percentage);

const Codes = struct {
    writer: *std.Io.Writer,
    bits: u32,
    bit_count: u5,
    block: [255]u8,
    length: u8,

    fn init(writer: *std.Io.Writer) Codes {
        return .{ .writer = writer, .bits = 0, .bit_count = 0, .block = undefined, .length = 0 };
    }

    fn flush(self: *Codes) !void {
        if (self.length == 0) return;
        try self.writer.writeByte(self.length);
        try self.writer.writeAll(self.block[0..self.length]);
        self.length = 0;
    }

    fn emit(self: *Codes, code: u16, width: u5) !void {
        self.bits |= @as(u32, code) << self.bit_count;
        self.bit_count += width;
        while (self.bit_count >= 8) {
            self.block[self.length] = @truncate(self.bits);
            self.length += 1;
            self.bits >>= 8;
            self.bit_count -= 8;
            if (self.length == self.block.len) try self.flush();
        }
    }
};

fn lzw(dictionary: *Dictionary, writer: *std.Io.Writer, indices: []const u8) !void {
    const clear = 256;
    const stop = 257;
    dictionary.clearRetainingCapacity();
    var output: Codes = .init(writer);
    var width: u5 = 9;
    var next: u16 = stop + 1;
    var prefix: u16 = indices[0];
    try writer.writeByte(8);
    try output.emit(clear, width);
    for (indices[1..]) |index| {
        const key = (@as(u32, prefix) << 8) | index;
        const entry = dictionary.getOrPutAssumeCapacity(key);
        if (entry.found_existing) {
            prefix = entry.value_ptr.*;
            continue;
        }
        try output.emit(prefix, width);
        prefix = index;
        // The decoder adds each dictionary entry one symbol later.
        if (next == dictionary_size) {
            try output.emit(clear, width);
            dictionary.clearRetainingCapacity();
            next = stop + 1;
            width = 9;
        } else {
            if (next == @as(u16, 1) << @intCast(width)) width += 1;
            entry.value_ptr.* = next;
            next += 1;
        }
    }
    try output.emit(prefix, width);
    if (width < 12 and next == @as(u16, 1) << @intCast(width)) width += 1;
    try output.emit(stop, width);
    if (output.bit_count != 0) try output.emit(0, 8 - output.bit_count);
    try output.flush();
    try writer.writeByte(0);
}

// Index zero clears the previous frame. Preserve exact colours when they fit.
fn paletteIndices(allocator: std.mem.Allocator, workspace: *pixel.Workspace, seen: *Dictionary, pixels: []const colors.RGBA, width: u16, palette: *[256]colors.RGBA, indices: []u8) !void {
    seen.clearRetainingCapacity();
    for (pixels, indices, 0..) |rgba, *index, i| {
        if (i > 0 and @backingInt(rgba) == @backingInt(pixels[i - 1])) {
            index.* = indices[i - 1];
            continue;
        }
        if (rgba.alpha < 128) {
            index.* = 0;
            continue;
        }
        var color = rgba;
        color.alpha = 255;
        const entry = seen.getOrPutAssumeCapacity(@backingInt(color));
        if (!entry.found_existing) {
            if (seen.count() == 256) break;
            entry.value_ptr.* = @intCast(seen.count());
            palette[seen.count()] = color;
        }
        index.* = @intCast(entry.value_ptr.*);
    } else return;
    const count = try pixel.render(allocator, workspace, pixels, width, .{ .colors = 255 }, palette, &.{ .rgba = null, .indices = indices });
    if (palette[0].alpha != 0) {
        @memmove(palette[1..][0..count], palette[0..count]);
        palette[0] = .transparent;
        for (indices) |*index| index.* += 1;
    }
}

pub fn compress(allocator: std.mem.Allocator, workspace: *pixel.Workspace, dictionary: *Dictionary, writer: *std.Io.Writer, pixels: []const colors.RGBA, width: u16) !void {
    var palette: [256]colors.RGBA = @splat(.transparent);
    const indices = try workspace.indexBuffer(allocator, pixels.len);
    // The palette and LZW passes never need the dictionary at the same time.
    try dictionary.ensureTotalCapacity(allocator, dictionary_size);
    try paletteIndices(allocator, workspace, dictionary, pixels, width, &palette, indices);
    for (palette) |color| try writer.writeInt(u24, @truncate(@backingInt(color)), .little);
    try lzw(dictionary, writer, indices);
}

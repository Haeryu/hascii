const std = @import("std");
const assets = @import("../assets.zig");

fn read(comptime T: type, bytes: []const u8, offset: usize) !T {
    if (offset > bytes.len or bytes.len - offset < @sizeOf(T)) return error.InvalidFont;
    return std.mem.readInt(T, bytes[offset..][0..@sizeOf(T)], .big);
}

fn sub(bytes: []const u8, offset: usize, length: usize) ![]const u8 {
    if (offset > bytes.len or length > bytes.len - offset) return error.InvalidFont;
    return bytes[offset..][0..length];
}

const Platform = enum(u16) {
    unicode = 0,
    macintosh = 1,
    windows = 3,
    _,
};

const WindowsEncoding = enum(u16) {
    unicode_bmp = 1,
    unicode_full = 10,
    _,
};

const NameId = enum(u16) {
    family = 1,
    typographic_family = 16,
    _,
};

const Format = enum(u16) {
    segment_mapping = 4,
    sequential_groups = 12,
    many_to_one = 13,
    _,
};

fn table(comptime woff: bool, allocator: std.mem.Allocator, bytes: []const u8, tag: *const [4]u8) !?[]const u8 {
    const count = try read(u16, bytes, if (woff) 12 else 4);
    for (0..count) |i| {
        const pos = if (woff) 44 + i * 20 else 12 + i * 16;
        if (!std.mem.eql(u8, try sub(bytes, pos, 4), tag)) continue;
        const offset = try read(u32, bytes, pos + if (woff) @as(usize, 4) else 8);
        const size = try read(u32, bytes, pos + if (woff) @as(usize, 8) else 12);
        const raw = try sub(bytes, offset, size);
        if (!woff) return raw;
        const length = try read(u32, bytes, pos + 12);
        if (length == size) return raw;
        if (length < size or length > 16 * 1024 * 1024) return error.InvalidFont;
        const decoded = try allocator.alloc(u8, length);
        try assets.inflate(raw, decoded, .zlib);
        return decoded;
    }
    return null;
}

pub const Info = struct {
    map: []u32,
    count: u16,
    family: []u8,
    unicode: bool,
    weight: u16,
    flags: u16,
};

// Both maxp versions count .notdef as a glyph.
pub fn allocateMap(allocator: std.mem.Allocator, maxp: []const u8) ![]u32 {
    const version = try read(u32, maxp, 0);
    if (version != 0x00005000 and version != 0x00010000) return error.InvalidFont;
    const glyph_count = try read(u16, maxp, 4);
    if (glyph_count == 0) return error.InvalidFont;
    return allocator.alloc(u32, glyph_count);
}

pub fn inspect(comptime woff: bool, allocator: std.mem.Allocator, bytes: []const u8) !Info {
    var arena: std.heap.ArenaAllocator = .init(allocator);
    defer arena.deinit();
    const scratch = arena.allocator();
    const maxp = try table(woff, scratch, bytes, "maxp") orelse return error.InvalidFont;
    const map = try allocateMap(allocator, maxp);
    errdefer allocator.free(map);
    const mapping = try table(woff, scratch, bytes, "cmap") orelse return error.NoUnicodeMap;
    const codepoints = try enumerate(mapping, map);
    var best: u4 = 0;
    var family: []const u8 = "";
    var unicode = true;
    if (try table(woff, scratch, bytes, "name")) |names| {
        const macintosh_roman = 0;
        const english_us = 0x0409;
        const count = try read(u16, names, 2);
        const strings = try read(u16, names, 4);
        for (0..count) |i| {
            const pos = 6 + 12 * i;
            if (pos + 12 > names.len) break;
            const name_id: NameId = @fromBackingInt(try read(u16, names, pos + 6));
            var score: u4 = switch (name_id) {
                .typographic_family => 5,
                .family => 1,
                else => continue,
            };
            const platform: Platform = @fromBackingInt(try read(u16, names, pos));
            const utf16 = switch (platform) {
                .unicode, .windows => true,
                .macintosh => if (try read(u16, names, pos + 2) == macintosh_roman) false else continue,
                else => continue,
            };
            if (utf16) score += 2;
            if (try read(u16, names, pos + 4) == english_us) score += 1;
            const length = try read(u16, names, pos + 8);
            if (score <= best or length == 0) continue;
            family = sub(names, @as(usize, strings) + try read(u16, names, pos + 10), length) catch continue;
            unicode = utf16;
            best = score;
        }
    }
    const os2 = try table(woff, scratch, bytes, "OS/2") orelse "";
    const weight = read(u16, os2, 4) catch 400;
    return .{
        .map = map,
        .count = @intCast(codepoints.len),
        .family = try allocator.dupe(u8, family),
        .unicode = unicode,
        .weight = if (weight >= 1 and weight <= 1000) weight else 400,
        .flags = read(u16, os2, 62) catch 0,
    };
}

fn add(map: []u32, cp: u21, id: u16) void {
    if (id == 0 or id >= map.len or cp < 0x20 or cp > 0x10ffff) return;
    if ((cp >= 0x7f and cp <= 0x9f) or (cp >= 0xd800 and cp <= 0xdfff)) return;
    if (map[id] == 0 or cp < map[id]) map[id] = cp;
}

fn format4(map: []u32, bytes: []const u8) !void {
    const count = @as(usize, try read(u16, bytes, 6)) / 2;
    if (16 + count * 8 > bytes.len) return error.InvalidFont;
    var next: u32 = 0;
    for (0..count) |i| {
        const base = 16 + 2 * i;
        const first = try read(u16, bytes, base + count * 2);
        const last = try read(u16, bytes, base - 2);
        if (first < next or last < first) return error.InvalidFont;
        if (first == 0xffff) break;
        next = @as(u32, last) + 1;
        const delta = try read(u16, bytes, base + count * 4);
        const index = base + count * 6;
        const offset = try read(u16, bytes, index);
        for (first..next) |cp| {
            var id: u16 = @intCast(cp);
            if (offset != 0) {
                id = try read(u16, bytes, index + offset + (cp - first) * 2);
                if (id == 0) continue;
            }
            add(map, @intCast(cp), id +% delta);
        }
    }
}

fn groups(map: []u32, bytes: []const u8, constant: bool) !void {
    const count = try read(u32, bytes, 12);
    if (count > (bytes.len - 16) / 12) return error.InvalidFont;
    var next: u32 = 0;
    for (0..count) |i| {
        const first = try read(u32, bytes, 16 + i * 12);
        const last = try read(u32, bytes, 20 + i * 12);
        const id = try read(u32, bytes, 24 + i * 12);
        if (first < next or first > last or last > 0x10ffff or id > 0xffff) return error.InvalidFont;
        next = last + 1;
        for (first..next) |cp| {
            const glyph_id = if (constant) id else id + @as(u32, @intCast(cp - first));
            if (glyph_id > std.math.maxInt(u16)) break;
            add(map, @intCast(cp), @intCast(glyph_id));
        }
    }
}

// Text export cannot represent a glyph without a standalone code point.
pub fn enumerate(bytes: []const u8, map: []u32) ![]u32 {
    @memset(map, 0);
    const count = try read(u16, bytes, 2);
    var bmp: ?u32 = null;
    var full: ?u32 = null;
    var many: ?u32 = null;
    for (0..count) |i| {
        const platform: Platform = @fromBackingInt(try read(u16, bytes, 4 + i * 8));
        const encoding_id = try read(u16, bytes, 6 + i * 8);
        switch (platform) {
            .unicode => {},
            .windows => {
                const encoding: WindowsEncoding = @fromBackingInt(encoding_id);
                if (encoding != .unicode_bmp and encoding != .unicode_full) continue;
            },
            else => continue,
        }
        const offset = try read(u32, bytes, 8 + i * 8);
        const format: Format = @fromBackingInt(try read(u16, bytes, offset));
        switch (format) {
            .segment_mapping => bmp = offset,
            .sequential_groups => full = offset,
            .many_to_one => many = offset,
            else => {},
        }
    }
    if (bmp) |offset| try format4(map, try sub(bytes, offset, try read(u16, bytes[offset..], 2)));
    for ([_]?u32{ full, many }, 0..) |opt, i| {
        if (opt) |offset| try groups(map, try sub(bytes, offset, try read(u32, bytes[offset..], 4)), i == 1);
    }
    var codepoint_count: u16 = 0;
    for (map) |cp| {
        if (cp != 0) {
            map[codepoint_count] = cp;
            codepoint_count += 1;
        }
    }
    if (codepoint_count == 0) return error.NoUnicodeMap;
    return map[0..codepoint_count];
}

test "maxp bounds the glyph map even when several characters share an ID" {
    const map = try allocateMap(std.testing.allocator, "\x00\x00\x50\x00\x00\x03");
    defer std.testing.allocator.free(map);
    try std.testing.expectEqual(3, map.len);
    @memset(map, 0);
    add(map, 'Z', 1);
    add(map, 'A', 1);
    add(map, 0x1fb00, 2);
    add(map, 'B', 3);
    try std.testing.expectEqualSlices(u32, &.{ 0, 'A', 0x1fb00 }, map);
}

test "reject unusable maxp headers" {
    try std.testing.expectError(error.InvalidFont, allocateMap(std.testing.allocator, "\x00\x01\x00\x00\x00"));
    try std.testing.expectError(error.InvalidFont, allocateMap(std.testing.allocator, "\x00\x01\x00\x00\x00\x00"));
    try std.testing.expectError(error.InvalidFont, allocateMap(std.testing.allocator, "\x00\x02\x00\x00\x00\x01"));
}

test "format 12 includes supplementary characters and rejects truncation" {
    const data = "\x00\x00\x00\x01\x00\x03\x00\x0a\x00\x00\x00\x0c" ++
        "\x00\x0c\x00\x00\x00\x00\x00\x1c\x00\x00\x00\x00\x00\x00\x00\x01" ++
        "\x00\x01\xfb\x00\x00\x01\xfb\x02\x00\x00\x00\x01";
    const map = try allocateMap(std.testing.allocator, "\x00\x01\x00\x00\x00\x04");
    defer std.testing.allocator.free(map);
    try std.testing.expectEqualSlices(u32, &.{ 0x1fb00, 0x1fb01, 0x1fb02 }, try enumerate(data, map));
    for (0..data.len) |length| {
        if (enumerate(data[0..length], map)) |_| return error.UnexpectedSuccess else |_| {}
    }
}

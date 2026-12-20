const std = @import("std");

pub fn inflate(input: []const u8, output: []u8, container: std.compress.flate.Container) !void {
    var reader: std.Io.Reader = .fixed(input);
    var window: [std.compress.flate.max_window_len]u8 = undefined;
    var deflate: std.compress.flate.Decompress = .init(&reader, container, &window);
    try deflate.reader.readSliceAll(output);
    var extra: [1]u8 = undefined;
    if (try deflate.reader.readSliceShort(&extra) != 0) return error.InvalidLength;
}

fn take(input: *[]const u8, byte_count: usize) ![]const u8 {
    if (byte_count > input.len) return error.Truncated;
    const data = input.*[0..byte_count];
    input.* = input.*[byte_count..];
    return data;
}

fn header(comptime T: type, input: *[]const u8, signature: [4]u8) !T {
    const data = try take(input, @sizeOf(T));
    const value = std.mem.bytesAsValue(T, data).*;
    if (!std.mem.eql(u8, &value.signature, &signature)) return error.InvalidHeader;
    return value;
}

fn resource(path: []const u8) ?[]const u8 {
    if (std.mem.eql(u8, path, "version.json")) return path;
    const prefix = "assets/minecraft/";

    if (!std.mem.startsWith(u8, path, prefix)) return null;
    const name = path[prefix.len..];
    for ([_][]const u8{ "blockstates/", "models/block/", "textures/block/", "textures/colormap/" }) |directory| {
        if (std.mem.startsWith(u8, name, directory)) {
            if (!(std.mem.endsWith(u8, name, ".json") or std.mem.endsWith(u8, name, ".png") or std.mem.endsWith(u8, name, ".mcmeta"))) return null;
            for (name) |byte| switch (byte) {
                'a'...'z', '0'...'9', '_', '-', '.', '/' => {},
                else => return null,
            };
            return name;
        }
    }
    return null;
}

// The JS reader expects both little-endian lengths before the name and data.
pub fn unpack(allocator: std.mem.Allocator, file: []const u8) ![]u8 {
    const end_pos = std.mem.findLast(u8, file, &std.zip.end_record_sig) orelse return error.InvalidJar;
    var tail = file[end_pos..];

    const end = try header(std.zip.EndRecord, &tail, std.zip.end_record_sig);
    if (end.disk_number != 0 or end.central_directory_disk_number != 0 or end.need_zip64() or end.central_directory_offset > end_pos or end.comment_len != tail.len) return error.InvalidJar;

    var directory = file[end.central_directory_offset..end_pos];
    if (directory.len != end.central_directory_size) return error.InvalidJar;

    const max_member_size = 1024 * 1024;
    var result: std.Io.Writer.Allocating = .init(allocator);
    errdefer result.deinit();

    var budget: usize = 64 * 1024 * 1024;
    for (0..end.record_count_total) |_| {
        const entry = try header(std.zip.CentralDirectoryFileHeader, &directory, std.zip.central_file_header_sig);
        const path = try take(&directory, entry.filename_len);

        _ = try take(&directory, entry.extra_len);
        _ = try take(&directory, entry.comment_len);

        const name = resource(path) orelse continue;
        if (entry.flags.encrypted or entry.local_file_header_offset >= end.central_directory_offset) return error.InvalidJar;

        var local = file[entry.local_file_header_offset..end.central_directory_offset];
        const member = try header(std.zip.LocalFileHeader, &local, std.zip.local_file_header_sig);
        if (member.compression_method != entry.compression_method or !std.mem.eql(u8, path, try take(&local, member.filename_len))) return error.InvalidHeader;

        _ = try take(&local, member.extra_len);

        const compressed = try take(&local, entry.compressed_size);
        if (entry.uncompressed_size > max_member_size) return error.AssetTooLarge;
        const record_size = 2 * @sizeOf(u32) + name.len + entry.uncompressed_size;
        if (record_size > budget) return error.AssetTooLarge;
        budget -= record_size;
        try result.writer.writeInt(u32, @intCast(name.len), .little);
        try result.writer.writeInt(u32, entry.uncompressed_size, .little);
        try result.writer.writeAll(name);

        const bytes = try result.writer.writableSlice(entry.uncompressed_size);
        switch (entry.compression_method) {
            .store => if (compressed.len == bytes.len) @memcpy(bytes, compressed) else return error.InvalidLength,
            .deflate => try inflate(compressed, bytes, .raw),
            else => return error.UnsupportedCompression,
        }

        if (std.hash.Crc32.hash(bytes) != entry.crc32) return error.InvalidChecksum;
    }

    if (result.written().len == 0) return error.InvalidJar;

    return result.toOwnedSlice();
}

test "ignore unrelated JAR members and reject truncated archives" {
    try std.testing.expect(resource("assets/minecraft/sounds.json") == null);
    try std.testing.expect(resource("minecraft/Main.class") == null);
    try std.testing.expectEqualStrings("textures/block/log.png", resource("assets/minecraft/textures/block/log.png").?);
    try std.testing.expectError(error.InvalidJar, unpack(std.testing.allocator, "bad"));
    try std.testing.expectError(error.Truncated, unpack(std.testing.allocator, "PK\x05\x06"));
}

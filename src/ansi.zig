const std = @import("std");
const engine = @import("text/engine.zig");
const colors = @import("color.zig");

pub const reset_style = "\x1b[0m";
pub const reverse_video = "\x1b[7m";
pub const cursor_column = "\x1b[{d}G";
pub const cursor_position = "\x1b[{d};{d}H";
pub const cursor_home = "\x1b[H";
pub const cursor_hide = "\x1b[?25l";
pub const cursor_show = "\x1b[?25h";
pub const screen_clear = "\x1b[2J";
pub const screen_alternate = "\x1b[?1049h";
pub const screen_normal = "\x1b[?1049l";

const foreground_rgb = "\x1b[38;2;";
const background_rgb = "\x1b[48;2;";
const reset_foreground = "\x1b[39m";
const reset_background = "\x1b[49m";

const rgb_mask: u32 = 0xffffff;
const default_color = rgb_mask + 1;

const Pen = struct {
    writer: *std.Io.Writer,
    foreground: u32,
    background: u32,

    fn init(writer: *std.Io.Writer) Pen {
        return .{ .writer = writer, .foreground = default_color, .background = default_color };
    }

    fn set(self: *Pen, layer: enum { foreground, background }, color: u32) !void {
        const current = if (layer == .foreground) &self.foreground else &self.background;
        if (current.* == color) return;
        if (color == default_color) {
            try self.writer.writeAll(if (layer == .foreground) reset_foreground else reset_background);
        } else {
            const prefix = if (layer == .foreground) foreground_rgb else background_rgb;
            var sequence: [prefix.len + 3 * "255;".len]u8 = undefined;
            @memcpy(sequence[0..prefix.len], prefix);
            // Leading zeros are overwritten, so all three channels need only one write.
            var length: u8 = prefix.len;
            for (colors.RGBA.fromHex(color).toChannels()) |channel| {
                sequence[length] = '0' + channel / 100;
                length += @intFromBool(channel >= 100);
                sequence[length] = '0' + (channel / 10) % 10;
                length += @intFromBool(channel >= 10);
                sequence[length] = '0' + channel % 10;
                sequence[length + 1] = ';';
                length += 2;
            }
            sequence[length - 1] = 'm';
            try self.writer.writeAll(sequence[0..length]);
        }
        current.* = color;
    }

    fn writeCell(self: *Pen, cell: *const engine.Cell) !void {
        try self.set(.background, if (cell.codepoint == 0) default_color else cell.background & rgb_mask);
        if (cell.codepoint <= ' ' or cell.foreground == cell.background or (cell.codepoint >= 127 and cell.codepoint <= 159) or
            cell.codepoint > 0x10ffff or (cell.codepoint >= 0xd800 and cell.codepoint <= 0xdfff))
        {
            return self.writer.writeByte(' ');
        }
        try self.set(.foreground, cell.foreground & rgb_mask);
        try self.writer.printUnicodeCodepoint(@intCast(cell.codepoint));
    }

    fn endRow(self: *Pen) !void {
        try self.writer.writeAll(reset_style ++ "\r\n");
        self.foreground = default_color;
        self.background = default_color;
    }
};

pub fn writeColor(writer: *std.Io.Writer, cells: []const engine.Cell, columns: usize, margin: u32) !void {
    if (columns == 0 or cells.len % columns != 0) return error.InvalidDimensions;
    var pen: Pen = .init(writer);
    try writer.writeAll(reset_style);
    for (0..cells.len / columns) |row| {
        if (margin != 0) try writer.print(cursor_column, .{@as(u64, margin) + 1});
        for (cells[row * columns ..][0..columns]) |*cell| try pen.writeCell(cell);
        try pen.endRow();
    }
}

fn pixelColor(pixel: colors.RGBA) u32 {
    return if (pixel.alpha == 0) default_color else pixel.toHex();
}

// Use the terminal default for the missing half of an odd final row.
pub fn writePixels(writer: *std.Io.Writer, pixels: []const colors.RGBA, width: usize, margin: u32) !void {
    if (width == 0 or pixels.len % width != 0) return error.InvalidDimensions;
    var pen: Pen = .init(writer);
    try writer.writeAll(reset_style);
    var row: usize = 0;
    while (row < pixels.len) : (row += 2 * width) {
        if (margin != 0) try writer.print(cursor_column, .{@as(u64, margin) + 1});
        for (0..width) |x| {
            const upper = pixelColor(pixels[row + x]);
            const lower = if (row + width < pixels.len) pixelColor(pixels[row + width + x]) else default_color;
            if (upper == lower) {
                try pen.set(.background, upper);
                try writer.writeByte(' ');
            } else if (upper == default_color) {
                try pen.set(.foreground, lower);
                try pen.set(.background, default_color);
                try writer.writeAll("▄");
            } else {
                try pen.set(.foreground, upper);
                try pen.set(.background, lower);
                try writer.writeAll("▀");
            }
        }
        try pen.endRow();
    }
}

test "terminal pixels preserve RGB order, empty halves and an odd last row" {
    var out: std.Io.Writer.Allocating = .init(std.testing.allocator);
    defer out.deinit();
    const pixels: [6]colors.RGBA = @bitCast([_]u32{ 0xff0000ff, 0, 0xffff0000, 0xff00ff00, 0xff302010, 0 });
    try writePixels(&out.writer, &pixels, 2, 0);
    try std.testing.expectEqualStrings("\x1b[0m\x1b[38;2;255;0;0m\x1b[48;2;0;0;255m▀\x1b[38;2;0;255;0m\x1b[49m▄\x1b[0m\r\n\x1b[38;2;16;32;48m▀ \x1b[0m\r\n", out.written());
}

test "glyph output cannot inject controls and repeated colours reuse SGR" {
    var out: std.Io.Writer.Allocating = .init(std.testing.allocator);
    defer out.deinit();
    var cells: [4]engine.Cell = @splat(.{ .codepoint = 'X', .advance = 8, .foreground = 0x123456, .background = 0xffef00, .index = 0 });
    cells[2].codepoint = 27;
    cells[3].codepoint = 0;
    try writeColor(&out.writer, &cells, 4, 0);
    try std.testing.expectEqualStrings("\x1b[0m\x1b[48;2;255;239;0m\x1b[38;2;18;52;86mXX \x1b[49m \x1b[0m\r\n", out.written());
}

test "black and white are distinct from the terminal default" {
    var out: std.Io.Writer.Allocating = .init(std.testing.allocator);
    defer out.deinit();
    const pixels: [4]colors.RGBA = @bitCast([_]u32{ 0xff000000, 0xffffffff, 0xffffffff, 0 });
    try writePixels(&out.writer, &pixels, 2, 3);
    try std.testing.expectEqualStrings("\x1b[0m\x1b[4G\x1b[38;2;0;0;0m\x1b[48;2;255;255;255m▀\x1b[38;2;255;255;255m\x1b[49m▀\x1b[0m\r\n", out.written());
}

test "SGR channels use unpadded decimal bytes" {
    var out: std.Io.Writer.Allocating = .init(std.testing.allocator);
    defer out.deinit();
    var pen: Pen = .init(&out.writer);
    for (0..256) |value| {
        const channel: u8 = @intCast(value);
        const rgb = colors.RGBA.fromChannels(.{ channel, 255 - channel, channel }, 255);
        const begin = out.written().len;
        try pen.set(.foreground, rgb.toHex());
        var expected: [32]u8 = undefined;
        const formatted = try std.fmt.bufPrint(&expected, "\x1b[38;2;{d};{d};{d}m", .{ channel, 255 - channel, channel });
        try std.testing.expectEqualStrings(formatted, out.written()[begin..]);
    }
}

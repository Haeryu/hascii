const Grid = @import("Grid.zig");
const std = @import("std");
const engine = @import("text/engine.zig");
const compact = @import("text/compact.zig");
const windows = @import("windows.zig");

const ansi = @import("ansi.zig");
const pixel = @import("pixel.zig");
const colors = @import("color.zig");
const pixel_art = @import("mosaic/pixel_art.zig");

const sixel_header = "\x1bP0;1q\"1;1;{d};20";
const sixel_end = "\x1b\\";
const plain_colors = "\x1b[38;2;29;30;43;48;2;250;247;241m";

const Mode = enum {
    color,
    ascii,
    braille,
    pixel,

    fn text(self: Mode) ?compact.Mode {
        return switch (self) {
            .ascii => .ascii,
            .braille => .braille,
            else => null,
        };
    }
};

fn layout(bounds: Grid, image: *const windows.Bitmap, aspect: f32, mode: ?compact.Mode, limit: u32) Grid {
    if (mode == null) return bounds.fitImage(image.width, image.height, aspect);
    const screen = bounds.fitImage(image.width, image.height, 0.5);
    const grid = Grid.fitText(image.width, image.height, screen.columns, limit);
    return .{ .columns = grid.columns, .rows = @min(bounds.rows, grid.rows) };
}

fn makeCells(alloc: std.mem.Allocator, pixels: []const u32, grid: Grid, font: *windows.Font, mode: ?compact.Mode) ![]engine.Cell {
    const cells = try alloc.alloc(engine.Cell, @as(usize, grid.rows) * grid.columns);
    errdefer alloc.free(cells);
    if (mode) |text_mode| {
        try compact.render(alloc, &font.text, text_mode, font.inputs, pixels, grid.columns, cells);
    } else {
        const cell_count = try engine.render(alloc, &font.atlas, pixels, grid.columns * 8, cells);
        std.debug.assert(cell_count == cells.len);
    }
    return cells;
}

// SIXEL preserves the selected font without changing the terminal profile.
fn previewGlyphs(out: *std.Io.Writer, font: *const windows.Font, cells: []const engine.Cell, grid: Grid, plain: bool, margin: u32, top: u32) !void {
    for (0..grid.rows) |y| {
        var x: usize = 0;
        while (x < grid.columns) : (x += 32) {
            const strip = cells[y * grid.columns + x ..][0..@min(32, grid.columns - x)];
            try out.print(ansi.cursor_position ++ sixel_header, .{ top + y, x + margin + 1, strip.len * 10 });
            for (strip, 0..) |*cell, i| {
                const foreground: colors.Vector = colors.RGBA.fromHex(if (plain) 0x1d1e2b else cell.foreground).toRGB();
                const background: colors.Vector = colors.RGBA.fromHex(if (plain) 0xfaf7f1 else cell.background).toRGB();
                for (0..8) |level| {
                    const blended = background + (foreground - background) * @as(colors.Vector, @splat(@as(f32, @floatFromInt(level)) / 7));
                    const percent: @Vector(3, u8) = @round(blended * @as(colors.Vector, @splat(100.0 / 255.0)));
                    try out.print("#{d};2;{d};{d};{d}", .{ i * 8 + level, percent[0], percent[1], percent[2] });
                }
            }
            for (0..4) |band| {
                if (band != 0) try out.writeByte('-');
                var masks: [32][8][10]u8 = @splat(@splat(@splat(0)));
                for (strip, 0..) |*cell, i| {
                    for (0..@min(6, 20 - band * 6)) |bit| {
                        const row = (band * 6 + bit) * 16 / 20;
                        const coverage = font.inputs[cell.index].alpha[row * 8 ..][0..8];
                        for (0..10) |col| {
                            const level: u3 = @intCast((@as(u16, coverage[(col * 8 + 4) / 10]) * 7 + 127) / 255);
                            masks[i][level][col] |= @as(u8, 1) << @intCast(bit);
                        }
                    }
                }
                for (0..8) |level| {
                    var skip: u16 = 0;
                    try out.writeByte('$');
                    for (masks[0..strip.len], 0..) |*mask, i| {
                        const pattern = &mask[level];
                        if (std.mem.allEqual(u8, pattern, 0)) {
                            skip += 10;
                            continue;
                        }
                        if (skip > 0) try out.print("!{d}?", .{skip});
                        skip = 0;
                        try out.print("#{d}", .{i * 8 + level});
                        for (pattern) |bits| try out.writeByte(63 + bits);
                    }
                }
            }
            try out.writeAll(sixel_end);
        }
    }
}

fn writeCells(out: *std.Io.Writer, cells: []const engine.Cell, grid: Grid, plain: bool, margin: u32) !void {
    if (!plain) return ansi.writeColor(out, cells, grid.columns, margin);
    for (0..grid.rows) |y| {
        if (margin != 0) try out.print(ansi.cursor_column, .{margin + 1});
        for (cells[y * grid.columns ..][0..grid.columns]) |*cell| {
            const codepoint: u21 = @intCast(cell.codepoint);
            var buf: [4]u8 = undefined;
            const byte_count = try std.unicode.utf8Encode(codepoint, &buf);
            try out.writeAll(buf[0..byte_count]);
        }
        if (y + 1 < grid.rows) try out.writeAll("\n");
    }
}

const ScreenInfo = extern struct {
    size: std.os.windows.COORD,
    cursor: std.os.windows.COORD,
    attributes: u16,
    left: i16,
    top: i16,
    right: i16,
    bottom: i16,
    maximum: std.os.windows.COORD,
};

const InputRecord = extern struct {
    kind: u16,
    down: i32,
    repeat: u16,
    key: u16,
    scan: u16,
    character: u16,
    modifiers: u32,
};

extern "kernel32" fn GetConsoleScreenBufferInfo(std.os.windows.HANDLE, *ScreenInfo) callconv(.winapi) i32;
extern "kernel32" fn GetConsoleOutputCP() callconv(.winapi) u32;
extern "kernel32" fn SetConsoleOutputCP(u32) callconv(.winapi) i32;
extern "kernel32" fn GetConsoleMode(std.os.windows.HANDLE, *u32) callconv(.winapi) i32;
extern "kernel32" fn SetConsoleMode(std.os.windows.HANDLE, u32) callconv(.winapi) i32;
extern "kernel32" fn ReadConsoleInputW(std.os.windows.HANDLE, *InputRecord, u32, *u32) callconv(.winapi) i32;

fn screenSize() ?Grid {
    var info: ScreenInfo = undefined;
    if (GetConsoleScreenBufferInfo(std.Io.File.stdout().handle, &info) == 0) return null;
    return .{
        .columns = @intCast(info.right - info.left + 1),
        .rows = @intCast(info.bottom - info.top + 1),
    };
}

fn readKey(input: std.os.windows.HANDLE) !InputRecord {
    while (true) {
        var event: InputRecord = undefined;
        var count: u32 = 0;
        if (ReadConsoleInputW(input, &event, 1, &count) == 0) return error.ReadConsole;
        if (event.kind == 4 or (event.kind == 1 and event.down != 0)) return event;
    }
}

fn pickFont(out: *std.Io.Writer, input: std.os.windows.HANDLE, fonts: []const []const u8, face: []const u8) !?[]const u8 {
    var index: usize = 0;
    for (fonts, 0..) |name, i| {
        if (std.ascii.eqlIgnoreCase(name, face)) index = i;
    }
    while (true) {
        const screen = screenSize() orelse return error.RequiresConsole;
        const rows = @max(1, @min(fonts.len, screen.rows -| 5));
        const first = @min(index -| (rows / 2), fonts.len - rows);
        try out.writeAll(ansi.reset_style ++ ansi.cursor_home ++ ansi.screen_clear ++ "  Font    Up/Down   A-Z   Enter select   Esc cancel\n\n");
        for (fonts[first..][0..rows], first..) |name, i| {
            if (i == index) try out.writeAll(ansi.reverse_video);
            try out.print("  {s}  " ++ ansi.reset_style ++ "\n", .{name});
        }
        try out.flush();
        const event = try readKey(input);
        if (event.kind == 4) continue;
        switch (event.key) {
            27 => return null,
            13 => return fonts[index],
            38 => index = (index + fonts.len - 1) % fonts.len,
            40 => index = (index + 1) % fonts.len,
            33 => index -|= rows,
            34 => index = @min(index + rows, fonts.len - 1),
            36 => index = 0,
            35 => index = fonts.len - 1,
            'A'...'Z' => {
                for (1..fonts.len + 1) |offset| {
                    const next = (index + offset) % fonts.len;
                    if (std.ascii.toUpper(fonts[next][0]) == event.key) {
                        index = next;
                        break;
                    }
                }
            },
            else => {},
        }
    }
}

const PixelPreset = struct { name: []const u8, colors: []const [4]u8, ramp: bool };

const Options = struct {
    path: ?[]const u8 = null,
    font: ?[]const u8 = null,
    list_fonts: bool = false,
    width: ?u16 = null,
    mode: Mode = .color,
    pixel_options: pixel.Options = .{},
    preset: ?*const PixelPreset = null,
    max_chars: u32 = 0,
    view: bool = false,
    basic: bool = false,

    const usage =
        \\hascii [image] [--width columns] [--font "font name"] [--view]
        \\  --mode color|ascii|braille|pixel  Select output format (default color)
        \\  --columns N   Set the maximum width, equivalent to --width
        \\  --max-chars N   Limit ASCII or Braille output, including line breaks
        \\  --colors N    Pixel palette size, 2..256 (default 32)
        \\  --palette auto|pocket|arcade|dusk
        \\  --dither none|bayer|floyd
        \\  --plain   Alias for --mode ascii
        \\  --view    Fit to window. Space switches mode, F picks a font, V toggles SIXEL, Q exits
        \\  --font NAME   Match this font. In --view, use SIXEL to show the selected face
        \\  --list-fonts  List available monospaced font families
        \\  --basic       Limit the terminal to the Basic Multilingual Plane
        \\
    ;

    fn parse(allocator: std.mem.Allocator, args: []const []const u8) !?Options {
        var options: Options = .{};
        var i: usize = 0;
        while (i < args.len) : (i += 1) {
            const arg = args[i];
            if (std.mem.eql(u8, arg, "--help")) return null;
            if (std.mem.eql(u8, arg, "--plain")) {
                options.mode = .ascii;
            } else if (std.mem.eql(u8, arg, "--mode")) {
                i += 1;
                if (i == args.len) return error.MissingMode;
                const name = args[i];
                for ([_]Mode{ .color, .ascii, .braille, .pixel }) |mode| {
                    if (std.ascii.eqlIgnoreCase(name, @tagName(mode))) {
                        options.mode = mode;
                        break;
                    }
                } else return error.InvalidMode;
            } else if (std.mem.eql(u8, arg, "--colors")) {
                i += 1;
                if (i == args.len) return error.MissingColors;
                options.pixel_options.colors = std.fmt.parseInt(pixel.ColorCount, args[i], 10) catch return error.InvalidColors;
                if (options.pixel_options.colors < 2 or options.pixel_options.colors > pixel.color_limit) return error.InvalidColors;
            } else if (std.mem.eql(u8, arg, "--palette")) {
                i += 1;
                if (i == args.len) return error.MissingPalette;
                options.preset = null;
                if (std.mem.eql(u8, args[i], "auto")) continue;
                const presets = try std.json.parseFromSliceLeaky([]const PixelPreset, allocator, @embedFile("pixel-palettes"), .{});
                for (presets) |*preset| {
                    if (!std.mem.eql(u8, preset.name, args[i])) continue;
                    if (preset.colors.len < 2 or preset.colors.len > pixel.color_limit) return error.InvalidPalette;
                    options.preset = preset;
                    break;
                } else return error.InvalidPalette;
            } else if (std.mem.eql(u8, arg, "--dither")) {
                i += 1;
                if (i == args.len) return error.MissingDither;
                options.pixel_options.dither = std.meta.stringToEnum(pixel.Dither, args[i]) orelse return error.InvalidDither;
            } else if (std.mem.eql(u8, arg, "--max-chars")) {
                i += 1;
                if (i == args.len) return error.MissingLimit;
                options.max_chars = try std.fmt.parseInt(u32, args[i], 10);
                if (options.max_chars == 0) return error.InvalidLimit;
            } else if (std.mem.eql(u8, arg, "--list-fonts")) {
                options.list_fonts = true;
            } else if (std.mem.eql(u8, arg, "--basic")) {
                options.basic = true;
            } else if (std.mem.eql(u8, arg, "--view")) {
                options.view = true;
            } else if (std.mem.eql(u8, arg, "--width") or std.mem.eql(u8, arg, "--columns")) {
                i += 1;
                if (i == args.len) return error.MissingWidth;
                options.width = try std.fmt.parseInt(u16, args[i], 10);
                if (options.width == 0) return error.InvalidWidth;
            } else if (std.mem.eql(u8, arg, "--font")) {
                i += 1;
                if (i == args.len) return error.MissingFont;
                options.font = args[i];
            } else if (options.path == null and !std.mem.startsWith(u8, arg, "-")) {
                options.path = arg;
            } else return error.InvalidArgument;
        }
        return options;
    }
};

fn writePixelArt(alloc: std.mem.Allocator, workspace: *pixel.Workspace, out: *std.Io.Writer, image: *const windows.Bitmap, grid: Grid, margin: u32, options: *const Options) !void {
    const count = @as(u64, grid.columns) * grid.rows;
    if (count > 4194304) return error.ImageTooLarge;
    const shrink = grid.columns < image.width and @max(grid.columns, grid.rows) <= 4096 and count <= 1048576;
    const scale: u3 = if (shrink) 4 else 1;
    const pixels = try image.sample(alloc, grid.columns * scale, grid.rows * scale, true);
    defer alloc.free(pixels);
    _ = colors.swapRedBlue(@ptrCast(pixels), false);
    var table: [pixel.color_limit]colors.RGBA = undefined;
    var pixel_options = options.pixel_options;
    if (options.preset) |preset| {
        pixel_options.palette = if (preset.ramp) .ramp else .fixed;
        pixel_options.colors = @intCast(preset.colors.len);
        for (preset.colors, 0..) |rgba, i| table[i] = @bitCast(rgba);
    }
    _ = try pixel_art.render(alloc, workspace, pixels, grid, pixel_options, &table, null);
    try ansi.writePixels(out, @ptrCast(pixels[0..@intCast(count)]), grid.columns, margin);
}

fn preview(alloc: std.mem.Allocator, workspace: *pixel.Workspace, out: *std.Io.Writer, image: *const windows.Bitmap, options: *const Options, fonts: []const []const u8, default: []const u8) !void {
    const input = std.Io.File.stdin().handle;
    var old_mode: u32 = undefined;
    if (GetConsoleMode(input, &old_mode) == 0 or
        SetConsoleMode(input, (old_mode | 8) & ~@as(u32, 1)) == 0) return error.RequiresConsole;
    defer _ = SetConsoleMode(input, old_mode);
    try out.writeAll(ansi.screen_alternate ++ ansi.cursor_hide);
    defer {
        out.writeAll(ansi.reset_style ++ ansi.cursor_show ++ ansi.screen_normal) catch {};
        out.flush() catch {};
    }

    var selected = options.mode;
    var face = options.font orelse default;
    var raster = options.font != null;
    const max_codepoint: u21 = if (options.basic) 0xffff else 0x10ffff;
    var font = try windows.Font.load(alloc, face, max_codepoint);
    defer font.deinit(alloc);
    const aspect = if (options.font != null) blk: {
        var native = try windows.Font.load(alloc, default, 126);
        defer native.deinit(alloc);
        break :blk native.aspect;
    } else font.aspect;

    while (true) {
        const screen = screenSize() orelse return error.RequiresConsole;
        const text_mode = selected.text();
        const plain = text_mode != null;
        const sixel = raster and text_mode != .braille and selected != .pixel;
        const bounds: Grid = .{
            .columns = @min(screen.columns -| 1, options.width orelse screen.columns),
            .rows = @max(1, screen.rows -| 2),
        };
        const grid = if (selected == .pixel)
            Grid.fitImage(.{ .columns = bounds.columns, .rows = 2 * bounds.rows }, image.width, image.height, 1)
        else
            layout(bounds, image, aspect, text_mode, options.max_chars);
        const lines = if (selected == .pixel) (grid.rows + 1) / 2 else grid.rows;
        const row = 1 + (screen.rows -| (lines + 1)) / 2;
        const margin = (screen.columns -| grid.columns) / 2;
        try out.print(ansi.reset_style ++ ansi.screen_clear ++ ansi.cursor_position, .{ row, 1 });
        if (selected == .pixel) {
            try writePixelArt(alloc, workspace, out, image, grid, margin, options);
        } else {
            const pixels = try image.rasterize(alloc, grid);
            defer alloc.free(pixels);
            const cells = try makeCells(alloc, pixels, grid, &font, text_mode);
            defer alloc.free(cells);
            if (sixel) {
                try previewGlyphs(out, &font, cells, grid, plain, margin, row);
            } else {
                if (plain) try out.writeAll(plain_colors);
                try writeCells(out, cells, grid, plain, margin);
            }
        }
        try out.writeAll(ansi.reset_style);
        if (screen.columns > 38) {
            try out.print(ansi.cursor_position ++ "Space mode   F font   V view   Q quit", .{ screen.rows, 2 });
            if (screen.columns > 90 and selected == .pixel) {
                try out.print("    pixel   {d} x {d}   {s}   {s}", .{
                    grid.columns, grid.rows, if (options.preset) |preset| preset.name else "auto", @tagName(options.pixel_options.dither),
                });
            } else if (screen.columns > 90) {
                try out.print("    {s}   {s}   {d} x {d}   {d} glyphs", .{
                    @tagName(selected), if (sixel) "SIXEL" else "Unicode", grid.columns, grid.rows, font.inputs.len,
                });
            }
            if (selected != .pixel and screen.columns > 90 + face.len) try out.print("   {s}", .{face});
        }
        try out.flush();
        while (true) {
            const event = try readKey(input);
            if (event.kind == 4) break;
            switch (event.character) {
                'q', 'Q', 3, 27 => return,
                ' ' => selected = switch (selected) {
                    .color => .ascii,
                    .ascii => .braille,
                    .braille => .pixel,
                    .pixel => .color,
                },
                'v', 'V' => raster = !raster,
                'f', 'F' => {
                    if (try pickFont(out, input, fonts, face)) |new_face| {
                        const replacement = try windows.Font.load(alloc, new_face, max_codepoint);
                        font.deinit(alloc);
                        font = replacement;
                        face = new_face;
                        raster = true;
                    }
                },
                else => continue,
            }
            break;
        }
    }
}

pub fn main(init: std.process.Init) !void {
    var workspace: pixel.Workspace = .init;
    defer workspace.deinit(init.gpa);
    const arena = init.arena.allocator();
    const args = try init.minimal.args.toSlice(arena);
    const options = (Options.parse(arena, args[1..]) catch |err| {
        std.debug.print("{s}", .{Options.usage});
        return err;
    }) orelse {
        std.debug.print("{s}", .{Options.usage});
        return;
    };
    const stdout = std.Io.File.stdout();
    const screen = screenSize();
    var mode: u32 = 0;
    const cp = GetConsoleOutputCP();
    if (screen != null) {
        if (GetConsoleMode(stdout.handle, &mode) == 0 or
            SetConsoleMode(stdout.handle, mode | 5) == 0) return error.ConsoleMode;
        _ = SetConsoleOutputCP(65001);
    }
    defer if (screen != null) {
        _ = SetConsoleOutputCP(cp);
        _ = SetConsoleMode(stdout.handle, mode);
    };
    var buffer: [65536]u8 = undefined;
    var writer = stdout.writerStreaming(init.io, &buffer);
    const fonts = try windows.FontList.installed(arena);
    if (options.list_fonts) {
        for (fonts) |name| try writer.interface.print("{s}\n", .{name});
        return writer.interface.flush();
    }
    const configured = windows.terminalFace(&init) catch null;
    const default = for (fonts) |name| {
        if (std.ascii.eqlIgnoreCase(name, configured orelse "")) break name;
    } else fonts[0];

    var token: usize = undefined;
    if (windows.GdiplusStartup(&token, &windows.Startup.init, null) != 0) return error.GdiPlusStartup;
    defer windows.GdiplusShutdown(token);
    const path = options.path orelse sample: {
        const bin_dir = try std.process.executableDirPathAlloc(init.io, arena);
        const installed = try std.fs.path.resolve(arena, &.{ bin_dir, "..", "web", "sample.png" });
        std.Io.Dir.cwd().access(init.io, installed, .{}) catch break :sample "web/sample.png";
        break :sample installed;
    };
    const image = windows.Bitmap.open(init.gpa, path) catch |err| {
        std.debug.print("Cannot load '{s}'\n{s}", .{ path, Options.usage });
        return err;
    };
    defer _ = windows.GdipDisposeImage(image.handle);
    if (options.view) {
        if (screen == null) return error.RequiresConsole;
        return preview(init.gpa, &workspace, &writer.interface, &image, &options, fonts, default);
    }
    const bounds: Grid = if (options.width) |width|
        .{ .columns = width, .rows = std.math.maxInt(u16) }
    else if (screen) |terminal|
        .{ .columns = terminal.columns -| 1, .rows = terminal.rows -| 2 }
    else
        .{ .columns = 120, .rows = std.math.maxInt(u16) };
    if (options.mode == .pixel) {
        const grid = Grid.fitImage(.{ .columns = bounds.columns, .rows = 2 * bounds.rows }, image.width, image.height, 1);
        try writePixelArt(init.gpa, &workspace, &writer.interface, &image, grid, 0, &options);
        return writer.interface.flush();
    }
    const max_codepoint: u21 = if (options.mode.text() != null) 126 else if (options.basic) 0xffff else 0x10ffff;
    var font = try windows.Font.load(init.gpa, options.font orelse default, max_codepoint);
    defer font.deinit(init.gpa);
    const grid = layout(bounds, &image, font.aspect, options.mode.text(), options.max_chars);
    const pixels = try image.rasterize(init.gpa, grid);
    defer init.gpa.free(pixels);
    const cells = try makeCells(init.gpa, pixels, grid, &font, options.mode.text());
    defer init.gpa.free(cells);
    try writeCells(&writer.interface, cells, grid, options.mode.text() != null, 0);
    try writer.interface.flush();
}

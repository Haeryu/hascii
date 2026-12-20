const Grid = @import("Grid.zig");
const std = @import("std");
const cmap = @import("text/cmap.zig");
const engine = @import("text/engine.zig");
const compact = @import("text/compact.zig");

const Size = extern struct { width: i32, height: i32 };
const DibHeader = extern struct {
    size: u32,
    width: i32,
    height: i32,
    planes: u16,
    bits: u16,
    compression: u32,
    image_bytes: u32,
    x_resolution: i32,
    y_resolution: i32,
    colors: u32,
    important: u32,

    fn init(glyph: Size) DibHeader {
        return .{
            .size = @sizeOf(DibHeader),
            .width = glyph.width,
            .height = -glyph.height,
            .planes = 1,
            .bits = 32,
            .compression = 0,
            .image_bytes = 0,
            .x_resolution = 0,
            .y_resolution = 0,
            .colors = 0,
            .important = 0,
        };
    }
};

extern "gdi32" fn CreateCompatibleDC(?std.os.windows.HANDLE) callconv(.winapi) ?std.os.windows.HANDLE;
extern "gdi32" fn DeleteDC(std.os.windows.HANDLE) callconv(.winapi) i32;
extern "gdi32" fn CreateFontW(
    i32,
    i32,
    i32,
    i32,
    i32,
    u32,
    u32,
    u32,
    u32,
    u32,
    u32,
    u32,
    u32,
    [*:0]const u16,
) callconv(.winapi) ?std.os.windows.HANDLE;
extern "gdi32" fn SelectObject(std.os.windows.HANDLE, std.os.windows.HANDLE) callconv(.winapi) ?std.os.windows.HANDLE;
extern "gdi32" fn DeleteObject(std.os.windows.HANDLE) callconv(.winapi) i32;
extern "gdi32" fn SetTextColor(std.os.windows.HANDLE, u32) callconv(.winapi) u32;
extern "gdi32" fn SetBkColor(std.os.windows.HANDLE, u32) callconv(.winapi) u32;
extern "gdi32" fn GetTextExtentPoint32W(std.os.windows.HANDLE, [*]const u16, i32, *Size) callconv(.winapi) i32;
extern "gdi32" fn GetFontData(std.os.windows.HANDLE, u32, u32, ?[*]u8, u32) callconv(.winapi) u32;
extern "kernel32" fn GetStringTypeW(u32, [*]const u16, i32, [*]u16) callconv(.winapi) i32;
extern "gdi32" fn CreateDIBSection(
    std.os.windows.HANDLE,
    *const DibHeader,
    u32,
    *?[*]u32,
    ?std.os.windows.HANDLE,
    u32,
) callconv(.winapi) ?std.os.windows.HANDLE;
extern "gdi32" fn TextOutW(std.os.windows.HANDLE, i32, i32, [*]const u16, i32) callconv(.winapi) i32;
extern "gdi32" fn GdiFlush() callconv(.winapi) i32;

pub const Font = struct {
    inputs: []engine.Input,
    atlas: engine.Atlas,
    text: compact.Workspace,
    aspect: f32,

    pub fn deinit(font: *Font, allocator: std.mem.Allocator) void {
        font.text.deinit(allocator);
        font.atlas.deinit(allocator);
        allocator.free(font.inputs);
    }

    pub fn load(alloc: std.mem.Allocator, face: []const u8, max_codepoint: u21) !Font {
        const dc = CreateCompatibleDC(null) orelse return error.NoDeviceContext;
        defer _ = DeleteDC(dc);
        const name = try std.unicode.utf8ToUtf16LeAllocZ(alloc, face);
        defer alloc.free(name);
        const font = CreateFontW(
            -64,
            0,
            0,
            0,
            400,
            0,
            0,
            0,
            1,
            0,
            0,
            4,
            1,
            name,
        ) orelse return error.NoFont;
        defer _ = DeleteObject(font);
        const previous = SelectObject(dc, font) orelse return error.NoFont;
        defer _ = SelectObject(dc, previous);
        var actual: [32]u16 = undefined;
        if (GetTextFaceW(dc, actual.len, &actual) <= 0) return error.NoFont;
        const resolved = try std.unicode.utf16LeToUtf8Alloc(alloc, std.mem.sliceTo(&actual, 0));
        defer alloc.free(resolved);
        if (!std.ascii.eqlIgnoreCase(face, resolved)) {
            std.debug.print("Font '{s}' unavailable. See --list-fonts.\n", .{face});
            return error.NoFont;
        }
        var size: Size = undefined;
        if (GetTextExtentPoint32W(dc, &[_]u16{'M'}, 1, &size) == 0 or
            size.width < 8 or size.height < 16) return error.InvalidFontSize;
        const glyph_width: usize = @intCast(size.width);
        const glyph_height: usize = @intCast(size.height);
        const header: DibHeader = .init(size);
        var bits: ?[*]u32 = null;
        const dib = CreateDIBSection(dc, &header, 0, &bits, null, 0) orelse
            return error.NoBitmap;
        defer _ = DeleteObject(dib);
        const old_bitmap = SelectObject(dc, dib) orelse return error.NoBitmap;
        defer _ = SelectObject(dc, old_bitmap);
        _ = SetTextColor(dc, 0xffffff);
        _ = SetBkColor(dc, 0);

        const tag = std.mem.readInt(u32, "cmap", .little);
        const length = GetFontData(dc, tag, 0, null, 0);
        if (length == 0xffffffff or length == 0) return error.NoUnicodeMap;
        const bytes = try alloc.alloc(u8, length);
        defer alloc.free(bytes);
        if (GetFontData(dc, tag, 0, bytes.ptr, length) != length) return error.NoUnicodeMap;
        const maxp_tag = std.mem.readInt(u32, "maxp", .little);
        var maxp_header: [6]u8 = undefined;
        if (GetFontData(dc, maxp_tag, 0, &maxp_header, maxp_header.len) != maxp_header.len) return error.InvalidFont;
        const map = try cmap.allocateMap(alloc, &maxp_header);
        defer alloc.free(map);
        var glyphs: std.ArrayList(engine.Input) = .empty;
        defer glyphs.deinit(alloc);
        for (try cmap.enumerate(bytes, map)) |cp| {
            // VT output requires exactly one column of advance per glyph.
            if (cp > max_codepoint) continue;
            var units: [2]u16 = undefined;
            const unit_count: i32 = if (cp <= 0xffff) blk: {
                units[0] = @intCast(cp);
                break :blk 1;
            } else blk: {
                units[0] = @intCast(0xd800 + ((cp - 0x10000) >> 10));
                units[1] = @intCast(0xdc00 + (cp & 0x3ff));
                break :blk 2;
            };
            var class: [2]u16 = undefined;
            if (GetStringTypeW(4, &units, unit_count, &class) == 0) continue;
            const nonspacing_or_wide = 0x0001 | 0x0004 | 0x0080 | 0x0100;
            if ((class[0] & nonspacing_or_wide) != 0) continue;
            var extent: Size = undefined;
            if (GetTextExtentPoint32W(dc, &units, unit_count, &extent) == 0 or extent.width != size.width) continue;
            if (TextOutW(dc, 0, 0, &units, unit_count) == 0 or GdiFlush() == 0) return error.GlyphRasterization;
            var input: engine.Input = .{ .codepoint = cp, .advance = 8, .alpha = undefined };
            for (&input.alpha, 0..) |*opacity, i| {
                const x = i % 8;
                const y = i / 8;
                const left = x * glyph_width / 8;
                const right = (x + 1) * glyph_width / 8;
                const top = y * glyph_height / 16;
                const bottom = (y + 1) * glyph_height / 16;
                var sum: u32 = 0;
                for (top..bottom) |row| {
                    for (left..right) |col| sum += bits.?[row * glyph_width + col] & 255;
                }
                opacity.* = @intCast(sum / ((right - left) * (bottom - top)));
            }
            try glyphs.append(alloc, input);
        }
        var atlas = try engine.Atlas.init(alloc, glyphs.items);
        errdefer atlas.deinit(alloc);
        return .{ .atlas = atlas, .text = .empty, .inputs = try glyphs.toOwnedSlice(alloc), .aspect = @as(f32, @floatFromInt(glyph_width)) / @as(f32, @floatFromInt(glyph_height)) };
    }
};

pub const Startup = extern struct {
    version: u32,
    callback: ?*anyopaque,
    no_thread: i32,
    no_codecs: i32,

    pub const init: Startup = .{ .version = 1, .callback = null, .no_thread = 0, .no_codecs = 0 };
};

pub extern "gdiplus" fn GdiplusStartup(*usize, *const Startup, ?*anyopaque) callconv(.winapi) i32;
pub extern "gdiplus" fn GdiplusShutdown(usize) callconv(.winapi) void;
extern "gdiplus" fn GdipLoadImageFromFile([*:0]const u16, *std.os.windows.HANDLE) callconv(.winapi) i32;
pub extern "gdiplus" fn GdipDisposeImage(std.os.windows.HANDLE) callconv(.winapi) i32;
extern "gdiplus" fn GdipGetImageWidth(std.os.windows.HANDLE, *u32) callconv(.winapi) i32;
extern "gdiplus" fn GdipGetImageHeight(std.os.windows.HANDLE, *u32) callconv(.winapi) i32;
extern "gdiplus" fn GdipCreateBitmapFromScan0(
    i32,
    i32,
    i32,
    i32,
    [*]u32,
    *std.os.windows.HANDLE,
) callconv(.winapi) i32;
extern "gdiplus" fn GdipGetImageGraphicsContext(std.os.windows.HANDLE, *std.os.windows.HANDLE) callconv(.winapi) i32;
extern "gdiplus" fn GdipDeleteGraphics(std.os.windows.HANDLE) callconv(.winapi) i32;
extern "gdiplus" fn GdipGraphicsClear(std.os.windows.HANDLE, u32) callconv(.winapi) i32;
extern "gdiplus" fn GdipSetInterpolationMode(std.os.windows.HANDLE, i32) callconv(.winapi) i32;
extern "gdiplus" fn GdipSetPixelOffsetMode(std.os.windows.HANDLE, i32) callconv(.winapi) i32;
extern "gdiplus" fn GdipCreateImageAttributes(*std.os.windows.HANDLE) callconv(.winapi) i32;
extern "gdiplus" fn GdipDisposeImageAttributes(std.os.windows.HANDLE) callconv(.winapi) i32;
extern "gdiplus" fn GdipSetImageAttributesWrapMode(std.os.windows.HANDLE, i32, u32, i32) callconv(.winapi) i32;
extern "gdiplus" fn GdipDrawImageRectRectI(std.os.windows.HANDLE, std.os.windows.HANDLE, i32, i32, i32, i32, i32, i32, i32, i32, i32, std.os.windows.HANDLE, ?std.os.windows.HANDLE, ?std.os.windows.HANDLE) callconv(.winapi) i32;

pub const Bitmap = struct {
    handle: std.os.windows.HANDLE,
    width: u32,
    height: u32,

    pub fn open(alloc: std.mem.Allocator, path: []const u8) !Bitmap {
        const name = try std.unicode.wtf8ToWtf16LeAllocZ(alloc, path);
        defer alloc.free(name);
        var image: Bitmap = undefined;
        if (GdipLoadImageFromFile(name, &image.handle) != 0) {
            return error.CannotOpenImage;
        }
        errdefer _ = GdipDisposeImage(image.handle);
        if (GdipGetImageWidth(image.handle, &image.width) != 0 or
            GdipGetImageHeight(image.handle, &image.height) != 0 or
            image.width == 0 or image.height == 0 or
            image.width > std.math.maxInt(i32) or image.height > std.math.maxInt(i32)) return error.BadImageSize;
        return image;
    }

    pub fn rasterize(image: *const Bitmap, alloc: std.mem.Allocator, grid: Grid) ![]u32 {
        return image.sample(alloc, grid.columns * 8, grid.rows * 16, false);
    }

    pub fn sample(image: *const Bitmap, alloc: std.mem.Allocator, image_width: u32, image_height: u32, transparent: bool) ![]u32 {
        if (image_width > std.math.maxInt(i32) / @sizeOf(u32) or image_height > std.math.maxInt(i32)) return error.BadImageSize;
        const width: i32 = @intCast(image_width);
        const height: i32 = @intCast(image_height);
        const pixels = try alloc.alloc(u32, try std.math.mul(usize, image_width, image_height));
        errdefer alloc.free(pixels);
        var bitmap: std.os.windows.HANDLE = undefined;
        const argb32 = 0x26200a;
        if (GdipCreateBitmapFromScan0(width, height, width * 4, argb32, pixels.ptr, &bitmap) != 0) return error.NoBitmap;
        defer _ = GdipDisposeImage(bitmap);
        var graphics: std.os.windows.HANDLE = undefined;
        if (GdipGetImageGraphicsContext(bitmap, &graphics) != 0) {
            return error.NoGraphics;
        }
        defer _ = GdipDeleteGraphics(graphics);
        // Mirror edges to prevent bicubic sampling from adding a white border.
        var attrs: std.os.windows.HANDLE = undefined;
        if (GdipCreateImageAttributes(&attrs) != 0) return error.NoImageAttributes;
        defer _ = GdipDisposeImageAttributes(attrs);
        const flip_xy = 3;
        const unit_pixel = 2;
        if (GdipSetImageAttributesWrapMode(attrs, flip_xy, 0, 0) != 0 or
            GdipGraphicsClear(graphics, if (transparent) 0 else 0xffffffff) != 0 or
            GdipSetInterpolationMode(graphics, 7) != 0 or
            GdipSetPixelOffsetMode(graphics, 4) != 0 or
            GdipDrawImageRectRectI(graphics, image.handle, 0, 0, width, height, 0, 0, @intCast(image.width), @intCast(image.height), unit_pixel, attrs, null, null) != 0)
        {
            return error.ResampleFailed;
        }
        return pixels;
    }
};

const LogFont = extern struct {
    metrics: [5]i32,
    italic: u8,
    underline: u8,
    strike: u8,
    charset: u8,
    precision: [3]u8,
    pitch: u8,
    face: [32]u16,

    const init: LogFont = .{
        .metrics = @splat(0),
        .italic = 0,
        .underline = 0,
        .strike = 0,
        .charset = 1,
        .precision = @splat(0),
        .pitch = 0,
        .face = @splat(0),
    };
};

extern "gdi32" fn GetTextFaceW(std.os.windows.HANDLE, i32, [*]u16) callconv(.winapi) i32;
extern "gdi32" fn EnumFontFamiliesExW(
    std.os.windows.HANDLE,
    *const LogFont,
    *const fn (*const LogFont, *const anyopaque, u32, *FontList) callconv(.winapi) i32,
    *FontList,
    u32,
) callconv(.winapi) i32;

pub const FontList = struct {
    faces: [][32]u16,
    count: usize,

    pub const empty: FontList = .{ .faces = &.{}, .count = 0 };

    fn collect(info: *const LogFont, _: *const anyopaque, kind: u32, list: *FontList) callconv(.winapi) i32 {
        if ((kind & 4) == 0 or info.face[0] == '@' or (info.pitch & 3) != 1) return 1;
        if (list.count < list.faces.len) list.faces[list.count] = info.face;
        list.count += 1;
        return 1;
    }

    fn less(_: void, a: []const u8, b: []const u8) bool {
        return std.ascii.lessThanIgnoreCase(a, b);
    }

    pub fn installed(arena: std.mem.Allocator) ![]const []const u8 {
        const dc = CreateCompatibleDC(null) orelse return error.NoDeviceContext;
        defer _ = DeleteDC(dc);
        // Fonts can be installed between the count and fill calls.
        var list: FontList = .empty;
        while (true) {
            list.count = 0;
            if (EnumFontFamiliesExW(dc, &LogFont.init, collect, &list, 0) == 0 or list.count == 0) return error.NoFixedPitchFonts;
            if (list.count <= list.faces.len) break;
            list.faces = try arena.realloc(list.faces, list.count);
        }
        const names = try arena.alloc([]const u8, list.count);
        for (list.faces[0..list.count], names) |*face, *name| name.* = try std.unicode.utf16LeToUtf8Alloc(arena, std.mem.sliceTo(face, 0));
        std.mem.sort([]const u8, names, {}, less);
        var unique: usize = 0;
        for (names) |name| {
            if (unique > 0 and std.ascii.eqlIgnoreCase(names[unique - 1], name)) continue;
            names[unique] = name;
            unique += 1;
        }
        return names[0..unique];
    }
};

pub fn terminalFace(init: *const std.process.Init) !?[]const u8 {
    const arena = init.arena.allocator();
    const local = init.environ_map.get("LOCALAPPDATA") orelse return null;
    const path = try std.fs.path.join(arena, &.{
        local, "Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState", "settings.json",
    });
    const json = try std.Io.Dir.cwd().readFileAlloc(init.io, path, arena, .unlimited);
    const FontOptions = struct { face: ?[]const u8 = null };
    const ProfileOptions = struct {
        guid: []const u8 = "",
        font: FontOptions = .{},
    };
    const ProfileListOptions = struct {
        defaults: ProfileOptions = .{},
        list: []const ProfileOptions = &.{},
    };
    const TerminalOptions = struct {
        defaultProfile: []const u8 = "",
        profiles: ProfileListOptions,
    };
    const options = try std.json.parseFromSliceLeaky(TerminalOptions, arena, json, .{ .ignore_unknown_fields = true });
    const active = init.environ_map.get("WT_PROFILE_ID") orelse options.defaultProfile;
    for (options.profiles.list) |*profile| {
        if (profile.font.face != null and std.ascii.eqlIgnoreCase(profile.guid, active)) return profile.font.face;
    }
    return options.profiles.defaults.font.face;
}

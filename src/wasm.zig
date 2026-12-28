const Grid = @import("Grid.zig");
const std = @import("std");
const engine = @import("text/engine.zig");
const memory = @import("wasm_io.zig");
const compact = @import("text/compact.zig");
const fourier = @import("fourier/fourier.zig");
const svg = @import("svg/svg.zig");
const art = @import("art.zig");
const print_layers = @import("print/layers.zig");
const art_image = @import("art_image.zig");
const tone = @import("image/tone.zig");
const ansi = @import("ansi.zig");
const pixel = @import("pixel.zig");
const pixel_art = @import("mosaic/pixel_art.zig");
const gif = @import("gif.zig");
const colors = @import("color.zig");
const downsample = @import("downsample.zig");
const matching = @import("minecraft/matching.zig");
const blocks = @import("minecraft/blocks.zig");
const schematic = @import("minecraft/schematic.zig");
const Layout = @import("minecraft/Layout.zig");
const Geometry = @import("Geometry.zig");

const layer_words = @sizeOf(blocks.Layer) / @sizeOf(u32);
const patch_words = @sizeOf(matching.Patch) / @sizeOf(u32);
const texture_pixels = 16 * 16;
const sample_pixels = 4 * 4;
const max_tile_side = 256;
const max_faces = std.math.maxInt(blocks.FaceCount);

comptime {
    std.debug.assert(@sizeOf(blocks.Layer) == 278 * 4);
    std.debug.assert(@sizeOf(blocks.Face) == 4 * 4);
    std.debug.assert(@sizeOf(blocks.Cube) == 9 * 4);
    std.debug.assert(@sizeOf(matching.Patch) == 21 * 4);
}

// JS writes layer records, sort indices and RGBA output into one buffer.
export fn composeFace(side: u32, count: u32) usize {
    if (side >= 6 or count == 0 or count > (memory.work.len -| texture_pixels) / (layer_words + 1)) return 0;
    const stop = count * layer_words;
    const layers = std.mem.bytesAsSlice(blocks.Layer, @as([]align(8) u8, @alignCast(std.mem.sliceAsBytes(memory.work[0..stop]))));
    const composed = memory.work[stop + count ..][0..texture_pixels];
    blocks.compose(@fromBackingInt(side), layers, memory.work[stop..][0..count], composed);
    return @intFromPtr(composed.ptr);
}

const cube_words = @sizeOf(blocks.Cube) / 4;
const face_words = @sizeOf(blocks.Face) / 4;
const entry_words = cube_words + face_words + texture_pixels + sample_pixels;
var catalog_info: [4]u32 = undefined;

export fn catalogBuffer(states: u32, atlas_words: usize) usize {
    if (states == 0 or states > max_faces or atlas_words > @as(usize, max_faces) * texture_pixels or atlas_words % texture_pixels != 0) return 0;
    return memory.workBuffer(atlas_words + states * entry_words);
}

export fn projectBlocks(side: u32, states: u32, atlas_words: usize) usize {
    if (side >= 6 or states == 0 or states > max_faces or atlas_words > memory.work.len or memory.work.len - atlas_words != states * entry_words) return 0;
    const data = memory.work[atlas_words..];
    const face_start = states * cube_words;
    const tile_start = face_start + states * face_words;
    const sample_start = tile_start + states * texture_pixels;
    const cubes = std.mem.bytesAsSlice(blocks.Cube, std.mem.sliceAsBytes(data[0..face_start]));
    const faces = std.mem.bytesAsSlice(blocks.Face, std.mem.sliceAsBytes(data[face_start..tile_start]));
    const tiles = data[tile_start..sample_start];
    const samples = data[sample_start..];
    const orientation: blocks.Side = @fromBackingInt(side);
    const count = blocks.catalog(orientation, cubes, memory.work[0..atlas_words], faces, tiles, samples) catch return 0;
    catalog_info = .{ count, @intFromPtr(faces.ptr), @intFromPtr(tiles.ptr), @intFromPtr(samples.ptr) };
    return @intFromPtr(&catalog_info);
}

export fn playerBlockLimit() u32 {
    return Layout.player_block_limit;
}

export fn playerBlockCount(columns: u32, rows: u32, frames: u32, period: u32) u64 {
    if (frames < 2 or @max(columns, rows, frames, period) > std.math.maxInt(u16)) return 0;
    const plan = Layout.Plan.init(@intCast(columns), @intCast(rows), @intCast(frames), @intCast(period)) catch return 0;
    return plan.player_blocks;
}

// A build must outlive the worker’s next render.
export fn exportBuild(columns: u32, rows: u32, side: u32, version: u32, now: u64, format: u32, palette_count: u32, frame_count: u32) usize {
    const kind = std.enums.fromInt(schematic.Format, format) orelse return 0;
    if (side >= 6 or palette_count > 65535 or columns == 0 or rows == 0 or columns > 65535 or rows > 65535 or columns * rows > memory.work.len) return 0;
    const frames = @max(frame_count, 1);
    if (frame_count > memory.work.len or columns * rows > (memory.work.len - frame_count) / frames) return 0;
    const block_count = columns * rows * frames;
    const palette = std.heap.wasm_allocator.alloc(schematic.State, palette_count) catch return 0;
    defer std.heap.wasm_allocator.free(palette);
    var names = std.mem.splitScalar(u8, std.mem.sliceAsBytes(memory.work[block_count + frame_count ..]), 0);
    for (palette) |*state| {
        state.* = .{ .name = names.next() orelse return 0, .properties = names.next() orelse return 0 };
    }
    const scene: schematic.Build = .{
        .columns = @intCast(columns),
        .rows = @intCast(rows),
        .side = @fromBackingInt(side),
        .indices = memory.work[0..block_count],
        .palette = palette,
        .version = version,
        .timestamp = now,
        .ticks = memory.work[block_count..][0..frame_count],
    };
    memory.clearResult();
    memory.result = .fromOwnedSlice(scene.encode(std.heap.wasm_allocator, kind) catch return 0);
    return @intFromPtr(memory.result.items.ptr);
}

export fn rasterBlocks(count: u32, columns: u32, tile_words: usize, left: u32, top: u32, width: u32, height: u32) usize {
    if (count > memory.work.len or tile_words > memory.work.len - count or columns == 0 or columns > 65535) return 0;
    if (width == 0 or height == 0 or left > columns * 16 or width > columns * 16 - left) return 0;
    const rows = count / columns;
    if (rows > 65535 or top > rows * 16 or height > rows * 16 - top or width > (std.math.maxInt(usize) / 4) / height) return 0;
    const length = width * height;
    const ptr = reserveBytes(length * 4);
    if (ptr == 0) return 0;
    const out: [*]u32 = @ptrFromInt(ptr);
    const tiles = memory.work[memory.work.len - tile_words ..];
    blocks.raster(memory.work[0..count], @intCast(columns), tiles, left, top, width, out[0..length]) catch return 0;
    return ptr;
}

export fn reserveBytes(length: usize) usize {
    memory.result.clearRetainingCapacity();
    memory.result.ensureTotalCapacityPrecise(std.heap.wasm_allocator, length) catch return 0;
    _ = memory.result.addManyAsSliceAssumeCapacity(length);
    return @intFromPtr(memory.result.items.ptr);
}

export fn crc32(length: usize) u32 {
    if (length > memory.result.items.len) return 0;
    return std.hash.Crc32.hash(memory.result.items[0..length]);
}

var paths: usize = 0;

export fn pathCount() usize {
    return paths;
}

var tone_workspace: tone.Workspace = .empty;
var pixel_workspace: pixel.Workspace = .init;
var pixel_table: [pixel.color_limit]colors.RGBA = undefined;

// JS reads the RGBA grid followed by one palette index per pixel.
export fn pixelArt(width: u32, height: u32, color_count: u32, palette_mode: u32, dither: u32, shrink: bool) usize {
    if (width == 0 or height == 0 or width > 16384 or height > 16384 or color_count < 2 or color_count > pixel.color_limit or palette_mode > @backingInt(pixel.Palette.ramp) or dither > @backingInt(pixel.Dither.floyd)) return 0;
    const count = width * height;
    if (shrink) {
        if (count > std.math.maxInt(usize) / 16 or memory.work.len != count * 16) return 0;
    } else if (memory.work.len != count + (count + 3) / 4) return 0;
    const indices = std.mem.sliceAsBytes(memory.work[count..])[0..count];
    const samples = if (shrink) memory.work else memory.work[0..count];
    const grid: Grid = .{ .columns = width, .rows = height };
    return pixel_art.render(std.heap.wasm_allocator, &pixel_workspace, samples, grid, .{
        .colors = @intCast(color_count),
        .palette = @fromBackingInt(@as(u2, @intCast(palette_mode))),
        .dither = @fromBackingInt(@as(u2, @intCast(dither))),
    }, &pixel_table, indices) catch 0;
}

var gif_dictionary: gif.Dictionary = .empty;

export fn gifPacket(width: u32, height: u32) usize {
    if (width == 0 or height == 0 or width > 65535 or height > 65535 or width * height != memory.work.len) return 0;
    memory.result.clearRetainingCapacity();
    var stream = std.Io.Writer.Allocating.fromArrayList(std.heap.wasm_allocator, &memory.result);
    defer memory.result = stream.toArrayList();
    gif.compress(std.heap.wasm_allocator, &pixel_workspace, &gif_dictionary, &stream.writer, @ptrCast(memory.work), @intCast(width)) catch return 0;
    return @intFromPtr(stream.written().ptr);
}

export fn pixelPalette() usize {
    return @intFromPtr(&pixel_table);
}

export fn terminal(columns: u32, height: u32, half_blocks: bool) usize {
    if (columns == 0 or height == 0 or columns > 16384 or height > 16384) return 0;
    const count = columns * height;
    memory.result.clearRetainingCapacity();
    var stream = std.Io.Writer.Allocating.fromArrayList(std.heap.wasm_allocator, &memory.result);
    defer memory.result = stream.toArrayList();
    if (half_blocks) {
        if (memory.work.len < count + (count + 3) / 4) return 0;
        ansi.writePixels(&stream.writer, @ptrCast(memory.work[0..count]), columns, 0) catch return 0;
    } else {
        if (count > cells.len) return 0;
        ansi.writeColor(&stream.writer, cells[0..count], columns, 0) catch return 0;
    }
    return @intFromPtr(stream.written().ptr);
}

var geometry: Geometry = .empty;

// Keep geometry words alive for the JS path cache across mode changes.
export fn releaseScratch() void {
    geometry.releaseWorkspace(std.heap.wasm_allocator);
    text_workspace.deinit(std.heap.wasm_allocator);
    text_workspace = .empty;
    if (atlas) |*loaded| loaded.releaseScratch(std.heap.wasm_allocator);
    memory.releaseWork();
    memory.clearResult();
}

export fn geometryWords() usize {
    return geometry.words.items.len;
}

fn beginTrace(width: u32, height: u32) bool {
    if (width == 0 or height == 0 or width > 4096 or height > 4096 or memory.work.len != width * height) return false;
    geometry.words.clearRetainingCapacity();
    paths = 0;
    return true;
}

export fn artwork(width: u32, height: u32, style: u32, amount: u32, strength: u32, variant: u32, original: bool) usize {
    if (!beginTrace(width, height)) return 0;
    const image: art_image.Image = .{
        .data = @ptrCast(memory.work),
        .width = @intCast(width),
        .height = @intCast(height),
    };
    if (amount == 0 or strength > 200 or variant > 2) return 0;
    const levels: print_layers.LayerCount = @intCast(std.math.clamp(amount, 2, print_layers.max_layers));
    const choice: u2 = @intCast(variant);
    const options: art.Options = switch (std.enums.fromInt(art.Style, style) orelse return 0) {
        .poly => .{ .poly = .{ .points = amount, .palette = @fromBackingInt(choice) } },
        .paper => .{ .paper = .{ .levels = levels, .original = original } },
        .pop => .{ .pop = .{ .levels = levels, .original = original } },
        .foil => .{ .foil = .{ .levels = levels, .original = original } },
        .stipple => if (amount > 200_000) return 0 else .{ .stipple = .{ .dots = @intCast(amount), .gain = @intCast(strength), .black = variant == 1 } },
        .engraving => .{ .engraving = .{ .spacing = std.math.cast(u16, amount) orelse return 0, .density = @intCast(strength), .original = original } },
        .halftone => .{ .halftone = .{ .pitch = std.math.cast(u16, amount) orelse return 0, .gain = @intCast(strength), .screen = @fromBackingInt(choice) } },
        .sketch => if (amount > 200) return 0 else .{ .sketch = .{ .density = @intCast(amount), .pressure = @intCast(strength), .tool = @fromBackingInt(choice), .original = original } },
    };
    paths = art.trace(std.heap.wasm_allocator, &pixel_workspace, &geometry, &image, &options) catch return 0;
    return @intFromPtr(geometry.words.items.ptr);
}

export fn applyTone(width: u32, height: u32, kind: u32) bool {
    if (width == 0 or height == 0 or width > 16384 or height > 16384 or memory.work.len != width * height or kind > @backingInt(tone.Tone.comics)) return false;
    tone.apply(std.heap.wasm_allocator, &tone_workspace, memory.work, width, @fromBackingInt(kind)) catch return false;
    return true;
}

export fn traceFourier(width: u32, height: u32, terms: u32, curves: u32, silhouette: bool) usize {
    if (!beginTrace(width, height)) return 0;
    if (terms > fourier.max_terms or curves > fourier.max_curves) return 0;
    paths = fourier.trace(std.heap.wasm_allocator, &geometry, memory.work, width, .{ .terms = @intCast(terms), .curves = @intCast(curves), .silhouette = silhouette }) catch 0;
    return if (paths > 0) @intFromPtr(geometry.words.items.ptr) else 0;
}

export fn traceImage(width: u32, height: u32, lines: bool, detail: u32, smoothing: u32, optimize: bool) usize {
    if (!beginTrace(width, height)) return 0;
    paths = svg.trace(std.heap.wasm_allocator, &geometry, memory.work, width, .{
        .lines = lines,
        .optimize = optimize,
        .detail = std.math.cast(u7, detail) orelse return 0,
        .smoothing = std.math.cast(u7, smoothing) orelse return 0,
    }) catch return 0;
    return @intFromPtr(geometry.words.items.ptr);
}

fn blockPatches(count: u32, faces: u32) ?[]matching.Patch {
    const words = (count + faces) * patch_words;
    if (memory.work.len < words + (count + faces) * sample_pixels) return null;
    return std.mem.bytesAsSlice(matching.Patch, std.mem.sliceAsBytes(memory.work[memory.work.len - words ..]));
}

export fn blockColors(width: u32, height: u32, faces: u32) usize {
    if (width == 0 or height == 0 or width > max_tile_side or height > max_tile_side or faces == 0 or faces > max_faces) return 0;
    const count = width * height;
    const padded_width = width + 2;
    const source_len = padded_width * (height + 2) * 16;
    if (memory.work.len != source_len + faces * 16 + (count + faces) * patch_words) return 0;
    const patches = blockPatches(count, faces) orelse return 0;
    for (patches[0..count], 0..) |*tile, i| {
        const start = (i / width + 1) * padded_width * 16 + (i % width + 1) * 4;
        tile.* = matching.Patch.read(memory.work[start..], padded_width * 4);
    }
    downsample.reduce(std.heap.wasm_allocator, &pixel_workspace.guide_rows, memory.work[0..source_len], memory.work[0..count], width, .block) catch return 0;
    for (patches[0..count], memory.work[0..count]) |*tile, pixel_rgba| tile.focus(pixel_rgba);
    for (patches[count..], 0..) |*tile, i| tile.* = matching.Patch.read(memory.work[source_len + i * 16 ..], 4);
    return @intFromPtr(patches.ptr);
}

export fn matchBlocks(count: u32, faces: u32) bool {
    if (count > max_tile_side * max_tile_side or faces == 0 or faces > max_faces) return false;
    const patches = blockPatches(count, faces) orelse return false;
    // Batch means can overwrite the tile pixels after patch extraction.
    matching.match(patches[0..count], patches[count..], memory.work[0..count], memory.work[count..][0 .. faces * sample_pixels]);
    return true;
}
export fn mixBlocks(width: u32, height: u32, faces: u32, x: u32, y: u32) void {
    if (width == 0 or height == 0 or width > max_tile_side or height > max_tile_side or faces == 0 or faces > max_faces) return;
    const count = width * height;
    const patches = blockPatches(count, faces) orelse return;
    matching.dither(patches[0..count], patches[count..], memory.work[0..count], width, x, y, memory.work[count..][0 .. faces * sample_pixels]);
}

var inputs: []engine.Input = &.{};
var text_workspace: compact.Workspace = .empty;
var atlas: ?engine.Atlas = null;
var cells: []engine.Cell = &.{};

export fn scan(length: usize) usize {
    return memory.scan(false, length);
}

const glyph_width = 8;
const glyph_height = 16;
const sheet_width = 256;
const sheet_height = 256;
const sheet_columns = sheet_width / glyph_width;
const sheet_capacity = sheet_columns * (sheet_height / glyph_height);

export fn glyphBuffer(count: u32) usize {
    if (count == 0 or count > engine.glyph_capacity) return 0;
    if (atlas) |*glyph_atlas| glyph_atlas.deinit(std.heap.wasm_allocator);
    atlas = null;
    text_workspace.invalidate();
    std.heap.wasm_allocator.free(inputs);
    inputs = &.{};
    inputs = std.heap.wasm_allocator.alloc(engine.Input, count) catch return 0;
    return memory.workBuffer(2 * count + sheet_width * sheet_height);
}

export fn importGlyphs(start: u32, count: u32) bool {
    if (start > inputs.len or count > inputs.len - start or count > sheet_capacity or memory.work.len != 2 * inputs.len + sheet_width * sheet_height) return false;
    text_workspace.invalidate();
    const sheet = memory.work[2 * inputs.len ..];
    for (inputs[start..][0..count], 0..) |*input, i| {
        input.codepoint = memory.work[2 * (start + i)];
        input.advance = memory.work[2 * (start + i) + 1];
        const top = (i / sheet_columns) * glyph_height * sheet_width + (i % sheet_columns) * glyph_width;
        for (&input.alpha, 0..) |*opacity, j| opacity.* = @intCast(sheet[top + (j / glyph_width) * sheet_width + j % glyph_width] >> 24);
    }
    if (start + count == inputs.len) memory.releaseWork();
    return true;
}

export fn prepare() bool {
    if (atlas) |*glyph_atlas| glyph_atlas.deinit(std.heap.wasm_allocator);
    atlas = null;
    atlas = engine.Atlas.init(std.heap.wasm_allocator, inputs) catch return false;
    return true;
}

export fn imageBuffer(width: u32, rows: u32, text: bool) usize {
    const size = @as(u64, width) * rows;
    if (size == 0 or size > std.math.maxInt(u32) / 64) return 0;
    var min_width: u32 = if (text) glyph_width else 1;
    if (!text) if (atlas) |*loaded| {
        min_width = loaded.groups[0].width;
        for (loaded.groups) |*group| min_width = @min(min_width, group.width);
    };
    const capacity: usize = @max(1, (width / min_width) * rows);
    if (cellBuffer(capacity) == 0) return 0;
    return memory.workBuffer(@intCast(size * glyph_height));
}

export fn cellBuffer(capacity: usize) usize {
    if (capacity == 0 or capacity > std.math.maxInt(usize) / @sizeOf(engine.Cell)) return 0;
    if (cells.len != capacity) {
        std.heap.wasm_allocator.free(cells);
        cells = &.{};
        cells = std.heap.wasm_allocator.alloc(engine.Cell, capacity) catch return 0;
    }
    return @intFromPtr(cells.ptr);
}

export fn fitWidth(budget: u32) u32 {
    if (atlas) |*loaded| return loaded.fitWidth(std.heap.wasm_allocator, budget) catch 0;
    return 0;
}

export fn columnStep() u32 {
    return atlas.?.step();
}
export fn groupData() usize {
    return @intFromPtr(atlas.?.groups.ptr);
}
export fn groupCount() u32 {
    return @intCast(atlas.?.groups.len);
}

export fn importRGBA() bool {
    return colors.swapRedBlue(@ptrCast(memory.work), true);
}

// A glyph is indivisible. The strongest sample sets the opacity for
// the entire cell, while empty cells still advance the text cursor.
export fn markEmpty(width: u32, count: u32) void {
    if (width == 0 or count > cells.len) return;
    var pixel_index: usize = 0;
    for (cells[0..count]) |*cell| {
        if (pixel_index >= memory.work.len or cell.advance > width - pixel_index % width) return;
        var opacity: u8 = 0;
        scan: for (0..glyph_height) |y| {
            for (memory.work[pixel_index + y * width ..][0..cell.advance]) |pixel_rgba| {
                const alpha: u8 = @intCast(pixel_rgba >> 24);
                opacity = @max(opacity, alpha);
                if (opacity == 255) break :scan;
            }
        }
        cell.opacity = opacity;
        if (opacity == 0) cell.codepoint = 0;
        pixel_index += cell.advance;
        if (pixel_index % width == 0) pixel_index += (glyph_height - 1) * width;
    }
}

export fn render(width: u32) usize {
    if (atlas) |*loaded| return engine.render(std.heap.wasm_allocator, loaded, memory.work, width, cells) catch 0;
    return 0;
}
export fn output() usize {
    return @intFromPtr(cells.ptr);
}

var dimensions: [4]u32 = undefined;

export fn textGrid(width: u32, height: u32, columns: u32, limit: u32, step: u32) usize {
    if (width == 0 or height == 0 or step == 0 or step > 8192) return 0;
    const maximum = Grid.maxColumns(width, height, step);
    const suggested = @min(maximum, @max(1, (width +| (step / 2)) / step));
    const requested = if (columns == 0) suggested else @min(columns, maximum);
    const grid = Grid.fitText(width, height, requested, limit);
    dimensions = .{ grid.columns, grid.rows, suggested, maximum };
    return @intFromPtr(&dimensions);
}

export fn renderText(columns: u32, dots: bool) usize {
    if (columns == 0 or memory.work.len == 0 or memory.work.len / (glyph_width * glyph_height) > cells.len) return 0;
    const count = memory.work.len / (glyph_width * glyph_height);
    compact.render(std.heap.wasm_allocator, &text_workspace, if (dots) .braille else .selected, inputs, memory.work, columns, cells[0..count]) catch return 0;
    return count;
}

export fn glyphData() usize {
    return @intFromPtr(atlas.?.glyphs.ptr);
}

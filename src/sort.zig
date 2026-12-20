const std = @import("std");

// std.sort.heap takes both records by value. Sorting by index keeps
// comparisons on the original storage without a second index array.
pub fn heap(comptime T: type, items: []T, comptime less: fn (*const T, *const T) bool) void {
    const Order = struct {
        records: []T,

        pub fn lessThan(self: *const @This(), a: usize, b: usize) bool {
            return less(&self.records[a], &self.records[b]);
        }

        pub fn swap(self: *const @This(), a: usize, b: usize) void {
            std.mem.swap(T, &self.records[a], &self.records[b]);
        }
    };
    const order: Order = .{ .records = items };
    std.sort.heapContext(0, items.len, &order);
}

import Foundation

/// Splits a server-sent event stream into the payloads of its `data:` lines.
/// Fed byte by byte, since only a line feed ends a line here: Foundation's
/// `lines` also breaks at U+2028, U+2029 and U+0085, which JSON carries
/// unescaped inside strings, so an event whose text held one arrived as two
/// halves that didn't decode, and its rows never showed.
struct SSEParser {
    private var line: [UInt8] = []

    /// The payload of the line `byte` ends, when that is a `data:` line.
    mutating func feed(_ byte: UInt8) -> Data? {
        guard byte == 0x0A else {
            line.append(byte)
            return nil
        }
        defer { line.removeAll(keepingCapacity: true) }
        if line.last == 0x0D { line.removeLast() }
        guard line.starts(with: Self.field) else { return nil }
        var payload = line.dropFirst(Self.field.count)
        if payload.first == 0x20 { payload = payload.dropFirst() }
        return Data(payload)
    }

    private static let field = Array("data:".utf8)
}

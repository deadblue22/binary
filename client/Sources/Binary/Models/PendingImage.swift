import Foundation

/// An image or document (PDF, text) waiting to be sent with a message.
struct PendingImage: Identifiable, Equatable {
    let id = UUID()
    let data: Data
    let mediaType: String
    /// Nil for documents.
    let thumbnail: PlatformImage?
    /// A document's file name; nil for images.
    var name: String?

    var wire: WireImage { WireImage(mediaType: mediaType, data: data.base64EncodedString(), name: name) }

    static func == (a: PendingImage, b: PendingImage) -> Bool { a.id == b.id }
}

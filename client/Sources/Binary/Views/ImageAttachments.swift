import ImageIO
import SwiftUI
import UniformTypeIdentifiers
import PhotosUI

/// Turns pasted, dropped or picked images into what the server accepts:
/// PNG / JPEG / GIF / WebP, at most 5 MB each, long side at most 2000 px.
/// PDFs and text files go as they are; all attachments together stay under
/// Claude's 32 MB request limit (base64 is a third larger).
enum ImageProcessor {
    static let maxPerMessage = 20
    static let maxDocumentBytes = 24_000_000
    /// What the file pickers offer besides images.
    static let documentTypes: [UTType] = [
        .pdf, .text, .sourceCode, .json, .xml, .commaSeparatedText, UTType("public.yaml"), UTType("net.daringfireball.markdown"), docx,
    ].compactMap { $0 }
    static let docx = UTType("org.openxmlformats.wordprocessingml.document")
    static let docxMediaType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    static let maxSide = 2000
    static let maxBytes = 5_000_000
    static let jpegAbove = 3_500_000

    static func prepare(_ data: Data, type hint: UTType? = nil) -> PendingImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let type = hint ?? (CGImageSourceGetType(src) as String?).flatMap { UTType($0) }
        // Animated formats go as they are when small enough.
        if let type, type.conforms(to: .gif) || type == UTType("org.webmproject.webp"), data.count <= maxBytes,
           let thumb = thumbnail(src) {
            return PendingImage(data: data, mediaType: type.conforms(to: .gif) ? "image/gif" : "image/webp", thumbnail: thumb)
        }
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxSide,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        var out = encode(cg, as: .png)
        var mediaType = "image/png"
        if let png = out, png.count > jpegAbove {
            out = encode(cg, as: .jpeg, quality: 0.85)
            mediaType = "image/jpeg"
        }
        guard let encoded = out, encoded.count <= maxBytes, let thumb = thumbnail(src) else { return nil }
        return PendingImage(data: encoded, mediaType: mediaType, thumbnail: thumb)
    }

    /// An image, PDF or text file; nil for anything else.
    static func prepare(url: URL) -> PendingImage? {
        guard let type = UTType(filenameExtension: url.pathExtension) else { return nil }
        // Picked files outside the app's sandbox need this on iOS; elsewhere it is a no-op.
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        if type.conforms(to: .image) {
            return (try? Data(contentsOf: url)).flatMap { prepare($0, type: type) }
        }
        let isPDF = type.conforms(to: .pdf)
        let isDocx = docx.map { type.conforms(to: $0) } ?? false
        let isText = !isDocx && documentTypes.contains { type.conforms(to: $0) && $0 != .pdf }
        guard isPDF || isText || isDocx,
              let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size <= maxDocumentBytes,
              let data = try? Data(contentsOf: url) else { return nil }
        // Text goes as UTF-8; other encodings would reach Claude garbled.
        if isText, !isPDF, String(data: data, encoding: .utf8) == nil { return nil }
        // The server reads a Word file's text.
        let mediaType = isPDF ? "application/pdf" : isDocx ? docxMediaType : "text/plain"
        return PendingImage(data: data, mediaType: mediaType, thumbnail: nil, name: url.lastPathComponent)
    }

    /// PNG or JPEG bytes of a bitmap.
    private static func encode(_ image: CGImage, as type: UTType, quality: Double? = nil) -> Data? {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, type.identifier as CFString, 1, nil) else { return nil }
        let props = quality.map { [kCGImageDestinationLossyCompressionQuality: $0] as CFDictionary }
        CGImageDestinationAddImage(dest, image, props)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }

    private static func thumbnail(_ src: CGImageSource) -> PlatformImage? {
        let opts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 240,
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, opts as CFDictionary) else { return nil }
        return PlatformImage(bitmap: cg)
    }

    /// Loads dropped items (files or image data).
    static func load(_ providers: [NSItemProvider], into add: @escaping @MainActor ([PendingImage]) -> Void) {
        for p in providers {
            if p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    guard let url, let img = prepare(url: url) else { return }
                    Task { @MainActor in add([img]) }
                }
            } else if p.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
                p.loadDataRepresentation(forTypeIdentifier: UTType.image.identifier) { data, _ in
                    guard let data, let img = prepare(data) else { return }
                    Task { @MainActor in add([img]) }
                }
            }
        }
    }

    /// Images on the clipboard, one per item, as copied (GIF and WebP stay animated).
    static func pasteboardImages() -> [PendingImage] {
        let pb = UIPasteboard.general
        let types = [UTType.png, .jpeg, .gif, UTType("org.webmproject.webp"), .heic, .tiff].compactMap { $0 }
        var out: [PendingImage] = []
        for i in 0..<pb.numberOfItems {
            for t in types {
                if let d = pb.data(forPasteboardType: t.identifier, inItemSet: IndexSet(integer: i))?.first,
                   let img = prepare(d, type: t) {
                    out.append(img)
                    break
                }
            }
        }
        if out.isEmpty {
            out = (pb.images ?? []).compactMap { $0.pngData().flatMap { prepare($0, type: .png) } }
        }
        return out
    }
}

/// The + at the left of the message box.
struct AttachButton: View {
    let add: ([PendingImage]) -> Void
    @State private var picking = false
    @State private var pickingFile = false
    @State private var items: [PhotosPickerItem] = []

    var body: some View {
        Menu {
            Button { picking = true } label: { Label(tr("Photo Library"), systemImage: "photo.on.rectangle") }
            Button { pickingFile = true } label: { Label(tr("Files"), systemImage: "doc") }
            Button { add(ImageProcessor.pasteboardImages()) } label: { Label(tr("Paste Image"), systemImage: "doc.on.clipboard") }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 15, weight: .semibold))
                .frame(width: 30, height: 32)
                .contentShape(Rectangle())
        }
        .buttonStyle(.icon(size: 30))
        .accessibilityLabel(tr("Attach Files"))
        .fileImporter(isPresented: $pickingFile, allowedContentTypes: [.image] + ImageProcessor.documentTypes, allowsMultipleSelection: true) { result in
            guard case .success(let urls) = result else { return }
            Task {
                let out = await Task.detached { urls.compactMap(ImageProcessor.prepare(url:)) }.value
                add(out)
            }
        }
        .photosPicker(isPresented: $picking, selection: $items, maxSelectionCount: ImageProcessor.maxPerMessage,
                      matching: .images, preferredItemEncoding: .current)
        .onChange(of: items) { _, picked in
            guard !picked.isEmpty else { return }
            items = []
            Task {
                var out: [PendingImage] = []
                for item in picked {
                    // Prepared off the main actor: photos can be large.
                    if let data = try? await item.loadTransferable(type: Data.self),
                       let img = await Task.detached(operation: { ImageProcessor.prepare(data) }).value {
                        out.append(img)
                    }
                }
                add(out)
            }
        }
    }
}

// MARK: - Views

/// Thumbnails of images about to be sent, each with a remove button.
struct AttachmentStrip: View {
    @Binding var images: [PendingImage]
    @State private var preview: PendingImage?
    @Environment(\.theme) private var theme

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 0) {
                ForEach(images) { img in
                    thumb(img)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(theme.c.border))
                        .contentShape(Rectangle())
                        .onTapGesture { if img.thumbnail != nil { preview = img } }
                        // Keep the entire remove target inside the tile and clear of its neighbour.
                        .padding([.top, .trailing], 16)
                        .overlay(alignment: .topTrailing) {
                            Button {
                                images.removeAll { $0.id == img.id }
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 11, weight: .bold))
                                    .foregroundStyle(.white)
                                    .frame(width: 24, height: 24)
                                    .background(Color(white: 0.09).opacity(0.86), in: Circle())
                                    .overlay(Circle().stroke(.white.opacity(0.55), lineWidth: 1))
                                    .shadow(color: .black.opacity(0.22), radius: 2, y: 1)
                                    .frame(width: 44, height: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(tr("Remove"))
                            .help(tr("Remove"))
                        }
                        .help((img.name ?? img.mediaType) + " · " + ByteCountFormatter.string(fromByteCount: Int64(img.data.count), countStyle: .file))
                }
            }
            .slimScrollers()
        }
        .scrollIndicators(.never)
        .sheet(item: $preview) { item in
            if let image = UIImage(data: item.data) ?? item.thumbnail {
                ImageViewer(image: image, key: nil)
            }
        }
    }

    /// An image's thumbnail, or a tile with a document's icon and name.
    @ViewBuilder
    private func thumb(_ img: PendingImage) -> some View {
        if let thumbnail = img.thumbnail {
            Image(platformImage: thumbnail)
                .resizable()
                .aspectRatio(contentMode: .fill)
                .frame(width: 64, height: 64)
        } else {
            VStack(spacing: 3) {
                Image(systemName: img.mediaType == "application/pdf" ? "doc.richtext" : "doc.text")
                    .font(.system(size: 20))
                Text(img.name ?? "")
                    .font(theme.font(.caption))
                    .lineLimit(2)
                    .truncationMode(.middle)
                    .multilineTextAlignment(.center)
            }
            .foregroundStyle(theme.c.textMuted)
            .padding(4)
            .frame(width: 88, height: 64)
            .background(theme.c.surfaceAlt)
        }
    }
}

/// iOS: images are pasted through the + menu (Paste Image); a text field
/// only takes text.
final class PasteCatcher {
    var active = false
    var onImages: (([PendingImage]) -> Void)?
    func install() {}
    func remove() {}
}

extension View {
    /// Accepts dropped image, PDF and text files and image data.
    func imageDrop(isTargeted: Binding<Bool>, add: @escaping @MainActor ([PendingImage]) -> Void) -> some View {
        onDrop(of: [.fileURL, .image], isTargeted: isTargeted) { providers in
            ImageProcessor.load(providers, into: add)
            return true
        }
    }
}

// MARK: - Images in the transcript

/// Loads an image a user message refers to.
struct ImageSource {
    var load: (String) async -> PlatformImage?
    var data: (String) async -> Data?
}

private struct ImageSourceKey: EnvironmentKey {
    static let defaultValue: ImageSource? = nil
}

extension EnvironmentValues {
    var imageSource: ImageSource? {
        get { self[ImageSourceKey.self] }
        set { self[ImageSourceKey.self] = newValue }
    }
}

/// A user-message image: thumbnail, click to view larger.
struct RemoteImageThumb: View {
    let key: String?
    var height: CGFloat = 240
    @Environment(\.imageSource) private var source
    @Environment(\.theme) private var theme
    @State private var image: PlatformImage?
    @State private var failed = false
    @State private var viewing = false

    var body: some View {
        Group {
            if let image {
                Image(platformImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: height * 1.6, maxHeight: height)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(theme.c.border))
                    .onTapGesture { viewing = true }
                    .help(tr("Click to enlarge"))
                    .sheet(isPresented: $viewing) {
                        ImageViewer(image: image, key: key)
                    }
            } else {
                VStack(spacing: 6) {
                    Image(systemName: failed ? "photo.badge.exclamationmark" : "photo")
                        .font(.system(size: 20))
                    if failed { Text(tr("Image unavailable")).font(theme.font(.small)) }
                }
                .foregroundStyle(theme.c.textFaint)
                .frame(width: 120, height: min(height, 90))
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(theme.c.surfaceAlt))
            }
        }
        .task(id: key) {
            guard let key, let source else { failed = true; return }
            image = await source.load(key)
            failed = image == nil
        }
    }
}

/// A message image full screen: pinch or double-tap to zoom, copy, share.
struct ImageViewer: View {
    @State private var feedback = CopyFeedback()
    let image: UIImage
    let key: String?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.theme) private var theme
    @State private var zoom: CGFloat = 1
    @State private var pinch: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var drag: CGSize = .zero

    var body: some View {
        NavigationStack {
            GeometryReader { g in
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(width: g.size.width, height: g.size.height)
                    .scaleEffect(zoom * pinch)
                    .offset(x: offset.width + drag.width, y: offset.height + drag.height)
                    .gesture(MagnifyGesture()
                        .onChanged { pinch = $0.magnification }
                        .onEnded { v in
                            zoom = min(max(zoom * v.magnification, 1), 6)
                            pinch = 1
                            if zoom == 1 { offset = .zero }
                        })
                    .simultaneousGesture(DragGesture()
                        .onChanged { v in if zoom > 1 { drag = v.translation } }
                        .onEnded { v in
                            if zoom > 1 { offset.width += v.translation.width; offset.height += v.translation.height }
                            drag = .zero
                        })
                    .onTapGesture(count: 2) {
                        withAnimation(.easeOut(duration: 0.2)) {
                            zoom = zoom > 1 ? 1 : 2.5
                            offset = .zero
                        }
                    }
            }
            .background(Color.black.ignoresSafeArea())
            .navigationTitle("\(Int(image.size.width * image.scale)) × \(Int(image.size.height * image.scale))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(tr("Done")) { dismiss() }
                }
                ToolbarItemGroup(placement: .primaryAction) {
                    Button { feedback.copy(image) } label: {
                        Label(feedback.message ?? tr("Copy"), systemImage: feedback.symbol ?? "doc.on.doc")
                    }
                    ShareLink(item: Image(uiImage: image), preview: SharePreview(tr("Image"), image: Image(uiImage: image)))
                }
            }
        }
    }
}

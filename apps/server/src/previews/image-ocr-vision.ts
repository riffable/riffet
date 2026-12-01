// Embedded so the packaged server can run either implementation without a separate asset.
export const visionSwift = /* language=swift */ String.raw`
import Foundation
import ImageIO
import NaturalLanguage
import Vision

func box(_ rect: CGRect) -> [String: Double] {
    ["x": Double(rect.minX), "y": Double(rect.minY), "w": Double(rect.width), "h": Double(rect.height)]
}

func fragmentRanges(_ text: String, _ fragments: NSRegularExpression, _ tokenizer: NLTokenizer) -> [NSRange] {
    fragments.matches(in: text, range: NSRange(text.startIndex..., in: text)).flatMap { match in
        guard match.range(at: 1).length > 0, let range = Range(match.range, in: text) else {
            return [match.range]
        }
        let segment = String(text[range])
        tokenizer.string = segment
        let tokens = tokenizer.tokens(for: segment.startIndex..<segment.endIndex).map { NSRange($0, in: segment) }
        guard tokens.reduce(0, { $0 + $1.length }) == match.range.length else { return [match.range] }
        return tokens.map { NSRange(location: match.range.location + $0.location, length: $0.length) }
    }
}

func recognize(
    path: String,
    maxPixels: Int,
    pattern: String,
    types: [String],
    tokenizer: NLTokenizer
) throws -> [String: Any] {
    let url = URL(fileURLWithPath: path)
    guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
          CGImageSourceGetCount(source) == 1,
          let type = CGImageSourceGetType(source),
          types.contains(type as String),
          let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = props[kCGImagePropertyPixelWidth] as? Int, width > 0,
          let height = props[kCGImagePropertyPixelHeight] as? Int, height > 0 else {
        return ["error": "unsupported"]
    }
    guard width <= maxPixels / height else { return ["error": "pixels"] }
    guard let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return ["error": "unsupported"] }

    let orientation = (props[kCGImagePropertyOrientation] as? UInt32)
        .flatMap(CGImagePropertyOrientation.init(rawValue:)) ?? .up
    let swapped = (5...8).contains(orientation.rawValue)
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    if #available(macOS 12, *), let supported = try? request.supportedRecognitionLanguages() {
        let preferred = ["zh-Hans", "en-US"].filter { supported.contains($0) }
        if !preferred.isEmpty { request.recognitionLanguages = preferred }
    }
    if #available(macOS 13, *) { request.automaticallyDetectsLanguage = true }
    try VNImageRequestHandler(cgImage: image, orientation: orientation, options: [:]).perform([request])

    let fragments = try NSRegularExpression(pattern: pattern)
    let lines = (request.results ?? []).compactMap { result -> [String: Any]? in
        guard let candidate = result.topCandidates(1).first, !candidate.string.isEmpty else { return nil }
        let text = candidate.string
        let ranges = fragmentRanges(text, fragments, tokenizer)
        let words = ranges.compactMap { fragment -> [String: Any]? in
            guard let range = Range(fragment, in: text),
                  let rectangle = try? candidate.boundingBox(for: range) else { return nil }
            return ["text": String(text[range]), "box": box(rectangle.boundingBox)]
        }
        return ["text": text, "box": box(result.boundingBox), "words": words.count == ranges.count ? words : []]
    }
    return ["width": swapped ? height : width, "height": swapped ? width : height, "lines": lines]
}

func writeJSON(_ payload: [String: Any], newline: Bool) throws {
    let data = try JSONSerialization.data(withJSONObject: payload)
    FileHandle.standardOutput.write(data)
    if newline { FileHandle.standardOutput.write(Data([0x0a])) }
}

let tokenizer = NLTokenizer(unit: .word)
tokenizer.setLanguage(.simplifiedChinese)

if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--worker" {
    while let line = readLine() {
        if line.isEmpty { continue }
        autoreleasepool {
            do {
                guard let data = line.data(using: .utf8),
                      let req = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let path = req["path"] as? String,
                      let maxPixels = req["maxPixels"] as? Int,
                      let pattern = req["fragments"] as? String,
                      let types = req["types"] as? [String] else {
                    try? writeJSON(["error": "unsupported"], newline: true)
                    return
                }
                let result = try recognize(path: path, maxPixels: maxPixels, pattern: pattern, types: types, tokenizer: tokenizer)
                try writeJSON(result, newline: true)
            } catch {
                try? writeJSON(["error": "failed"], newline: true)
            }
        }
    }
    exit(0)
}

do {
    let payload = try recognize(
        path: CommandLine.arguments[1],
        maxPixels: Int(CommandLine.arguments[2])!,
        pattern: CommandLine.arguments[3],
        types: Array(CommandLine.arguments.dropFirst(4)),
        tokenizer: tokenizer
    )
    try writeJSON(payload, newline: false)
} catch {
    FileHandle.standardError.write(Data(String(describing: error).utf8))
    exit(1)
}
`;

export const visionJxa = /* language=javascript */ String.raw`
ObjC.import('Foundation');
ObjC.import('ImageIO');
ObjC.import('NaturalLanguage');
ObjC.import('Vision');

function readRef(ref) {
  return ObjC.deepUnwrap(ObjC.castRefToObject(ref));
}

function box(rect) {
  return { x: rect.origin.x, y: rect.origin.y, w: rect.size.width, h: rect.size.height };
}

function fragmentRanges(string, text, fragments, tokenizer) {
  const matches = fragments.matchesInStringOptionsRange(string, 0, $.NSMakeRange(0, text.length));
  const ranges = [];
  for (let index = 0; index < Number(matches.count); index += 1) {
    const match = matches.objectAtIndex(index);
    const range = match.range;
    if (!Number(match.rangeAtIndex(1).length)) {
      ranges.push(range);
      continue;
    }
    const length = Number(range.length);
    tokenizer.string = string.substringWithRange(range);
    const tokens = tokenizer.tokensForRange($.NSMakeRange(0, length));
    const pieces = [];
    let covered = 0;
    for (let token = 0; token < Number(tokens.count); token += 1) {
      const piece = tokens.objectAtIndex(token).rangeValue;
      const size = Number(piece.length);
      pieces.push($.NSMakeRange(Number(range.location) + Number(piece.location), size));
      covered += size;
    }
    if (covered === length) ranges.push(...pieces);
    else ranges.push(range);
  }
  return ranges;
}

function run(argv) {
  const url = $.NSURL.fileURLWithPath(argv[0]);
  const source = $.CGImageSourceCreateWithURL(url, null);
  if (Number($.CGImageSourceGetCount(source)) !== 1) return JSON.stringify({ error: 'unsupported' });
  const type = readRef($.CGImageSourceGetType(source));
  if (!type || argv.slice(3).indexOf(type) === -1) return JSON.stringify({ error: 'unsupported' });
  const props = readRef($.CGImageSourceCopyPropertiesAtIndex(source, 0, null));
  if (!props || !(props.PixelWidth > 0 && props.PixelHeight > 0)) return JSON.stringify({ error: 'unsupported' });
  const width = props.PixelWidth, height = props.PixelHeight;
  if (width * height > Number(argv[1])) return JSON.stringify({ error: 'pixels' });
  const orientation = props.Orientation >= 1 && props.Orientation <= 8 ? props.Orientation : 1;
  const image = $.CGImageSourceCreateImageAtIndex(source, 0, null);

  const error = Ref();
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = $.VNRequestTextRecognitionLevelAccurate;
  request.usesLanguageCorrection = true;
  if (request.respondsToSelector('supportedRecognitionLanguagesAndReturnError:')) {
    const supported = ObjC.deepUnwrap(request.supportedRecognitionLanguagesAndReturnError(error)) || [];
    const preferred = ['zh-Hans', 'en-US'].filter(language => supported.indexOf(language) >= 0);
    if (preferred.length) request.recognitionLanguages = $(preferred);
  }
  if (request.respondsToSelector('setAutomaticallyDetectsLanguage:')) request.automaticallyDetectsLanguage = true;
  const handler = $.VNImageRequestHandler.alloc.initWithCGImageOrientationOptions(image, orientation, $({}));
  if (!handler.performRequestsError($([request]), error)) throw Error(ObjC.unwrap(error[0].localizedDescription));

  // ICU gives Swift and JXA the same fragment ranges, including UTF-16 offsets.
  const fragments = $.NSRegularExpression.regularExpressionWithPatternOptionsError(argv[2], 0, error);
  const tokenizer = $.NLTokenizer.alloc.initWithUnit($.NLTokenUnitWord);
  tokenizer.setLanguage('zh-Hans');
  const lines = [];
  const results = request.results;
  for (let index = 0; index < Number(results.count); index += 1) {
    const observation = results.objectAtIndex(index);
    const candidate = observation.topCandidates(1).firstObject;
    const text = ObjC.unwrap(candidate.string);
    if (!text) continue;
    const ranges = fragmentRanges(candidate.string, text, fragments, tokenizer);
    const words = [];
    for (const range of ranges) {
      const rectangle = candidate.boundingBoxForRangeError(range, error);
      if (!rectangle.isNil()) words.push({ text: ObjC.unwrap(candidate.string.substringWithRange(range)), box: box(rectangle.boundingBox) });
    }
    lines.push({ text, box: box(observation.boundingBox), words: words.length === ranges.length ? words : [] });
  }
  const swapped = orientation >= 5;
  return JSON.stringify({ width: swapped ? height : width, height: swapped ? width : height, lines });
}
`;

pub const LIMIT: usize = 6 * 1024 * 1024;

const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub struct Image {
    pub extension: &'static str,
    pub bytes: Vec<u8>,
}

pub fn mime(extension: &str) -> Option<&'static str> {
    match extension {
        "png" => Some("image/png"),
        "jpg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

pub fn matches(extension: &str, bytes: &[u8]) -> bool {
    match extension {
        "png" => bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47]),
        "jpg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "gif" => bytes.starts_with(&[0x47, 0x49, 0x46, 0x38]),
        "webp" => {
            bytes.starts_with(&[0x52, 0x49, 0x46, 0x46])
                && bytes.get(8..).is_some_and(|rest| rest.starts_with(b"WEBP"))
        }
        _ => false,
    }
}

pub fn decode(data_url: &str) -> Result<Image, &'static str> {
    let rest = data_url
        .strip_prefix("data:image/")
        .ok_or("invalid_cover")?;
    let (kind, encoded) = rest.split_once(";base64,").ok_or("invalid_cover")?;
    let extension = match kind {
        "png" => "png",
        "jpeg" => "jpg",
        "gif" => "gif",
        "webp" => "webp",
        _ => return Err("invalid_cover"),
    };
    if encoded.is_empty()
        || !encoded
            .bytes()
            .all(|byte| byte == b'=' || REVERSE[byte as usize] != 255)
    {
        return Err("invalid_cover");
    }
    if encoded.len() > (LIMIT * 4).div_ceil(3) + 4 {
        return Err("cover_too_large");
    }
    let bytes = base64_decode(encoded);
    if bytes.is_empty() || bytes.len() > LIMIT {
        return Err("cover_too_large");
    }
    if !matches(extension, &bytes) {
        return Err("invalid_cover");
    }
    Ok(Image { extension, bytes })
}

pub fn data_url(name: &str, bytes: &[u8]) -> Option<String> {
    let extension = name
        .strip_prefix("cover.")
        .or_else(|| name.strip_prefix("icon."))?;
    let mime = mime(extension)?;
    if bytes.len() > LIMIT || !matches(extension, bytes) {
        return None;
    }
    Some(format!("data:{mime};base64,{}", base64_encode(bytes)))
}

const REVERSE: [u8; 256] = {
    let mut table = [255u8; 256];
    let mut index = 0;
    while index < 64 {
        table[TABLE[index] as usize] = index as u8;
        index += 1;
    }
    table
};

fn base64_decode(encoded: &str) -> Vec<u8> {
    let bytes = encoded.as_bytes();
    let symbols = &bytes[..bytes
        .iter()
        .position(|byte| *byte == b'=')
        .unwrap_or(bytes.len())];
    let mut out = Vec::with_capacity(symbols.len() / 4 * 3 + 2);
    let mut chunks = symbols.chunks_exact(4);
    for chunk in &mut chunks {
        let value = (u32::from(REVERSE[chunk[0] as usize]) << 18)
            | (u32::from(REVERSE[chunk[1] as usize]) << 12)
            | (u32::from(REVERSE[chunk[2] as usize]) << 6)
            | u32::from(REVERSE[chunk[3] as usize]);
        out.extend_from_slice(&value.to_be_bytes()[1..]);
    }
    let rest = chunks.remainder();
    if rest.len() >= 2 {
        let value = rest
            .iter()
            .enumerate()
            .fold(0u32, |value, (index, symbol)| {
                value | (u32::from(REVERSE[*symbol as usize] & 63) << (18 - index * 6))
            });
        out.extend_from_slice(&value.to_be_bytes()[1..rest.len()]);
    }
    out
}

pub fn base64_text(encoded: &str) -> Option<String> {
    let mut text: String = encoded
        .chars()
        .filter(|c| !matches!(c, ' ' | '\t' | '\n' | '\r' | '\u{c}'))
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            c => c,
        })
        .collect();
    if text.len().is_multiple_of(4) {
        for _ in 0..2 {
            if text.ends_with('=') {
                text.pop();
            }
        }
    }
    let digits = text
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/'));
    if !digits || text.len() % 4 == 1 {
        return None;
    }
    let bytes = base64_decode(&text);
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    Some(String::from_utf8_lossy(bytes).into_owned())
}

pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = Vec::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut chunks = bytes.chunks_exact(3);
    for chunk in &mut chunks {
        let value = (u32::from(chunk[0]) << 16) | (u32::from(chunk[1]) << 8) | u32::from(chunk[2]);
        out.extend_from_slice(&[
            TABLE[(value >> 18) as usize & 63],
            TABLE[(value >> 12) as usize & 63],
            TABLE[(value >> 6) as usize & 63],
            TABLE[value as usize & 63],
        ]);
    }
    let rest = chunks.remainder();
    if !rest.is_empty() {
        let value = rest.iter().enumerate().fold(0u32, |value, (index, byte)| {
            value | (u32::from(*byte) << (16 - index * 8))
        });
        for index in 0..4 {
            out.push(if index <= rest.len() {
                TABLE[(value >> (18 - index * 6)) as usize & 63]
            } else {
                b'='
            });
        }
    }
    String::from_utf8(out).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_like_the_javascript_runtime() {
        for (input, expected) in [
            ("QQ==QQ==", vec![65]),
            ("QQ=QQ", vec![65]),
            ("QUJD", vec![65, 66, 67]),
            ("QUJ", vec![65, 66]),
            ("QU", vec![65]),
            ("Q", vec![]),
            ("=QQ", vec![]),
            ("Q=Q=", vec![]),
            ("QUJD=QUJD", vec![65, 66, 67]),
            ("Q/+/", vec![67, 255, 191]),
            ("QR==", vec![65]),
        ] {
            assert_eq!(base64_decode(input), expected, "{input}");
        }
    }

    #[test]
    fn round_trips_and_checks_signatures() {
        let png = [0x89, 0x50, 0x4e, 0x47, 1, 2, 3];
        let url = data_url("cover.png", &png).expect("png");
        assert_eq!(url, "data:image/png;base64,iVBORwECAw==");
        let image = decode(&url).expect("decoded");
        assert_eq!(
            (image.extension, image.bytes.as_slice()),
            ("png", png.as_slice())
        );
        assert_eq!(
            decode("data:image/jpeg;base64,iVBORwECAw==").err(),
            Some("invalid_cover")
        );
        assert_eq!(
            decode("data:image/png;base64,=").err(),
            Some("cover_too_large")
        );
        assert_eq!(
            decode("data:image/bmp;base64,QQ==").err(),
            Some("invalid_cover")
        );
        assert_eq!(
            decode("data:image/png;base64,QQ ==").err(),
            Some("invalid_cover")
        );
        assert!(data_url("cover.bmp", &png).is_none());
        assert!(data_url("icon.webp", b"RIFF0000WEBPx").is_some());
        assert!(data_url("icon.webp", b"RIFF0000WEB").is_none());
    }
}

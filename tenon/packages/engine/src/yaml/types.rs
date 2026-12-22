const BASE64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=\n\r";

pub enum Implicit {
    Null,
    Bool(bool),
    Int(f64),
    Float(f64),
    Timestamp(f64),
    Merge,
}

fn ascii(data: &[u16]) -> Option<String> {
    data.iter()
        .all(|unit| *unit < 0x80)
        .then(|| data.iter().map(|unit| *unit as u8 as char).collect())
}

pub fn implicit(data: &[u16]) -> Option<Implicit> {
    let first = *data.first()?;
    if !(first < 0x80 && b"~nNtTfF+-.<0123456789".contains(&(first as u8))) {
        return None;
    }
    let mut buffer = [0u8; 64];
    let owned;
    let text: &str = if data.len() <= buffer.len() {
        for (slot, unit) in buffer.iter_mut().zip(data) {
            if *unit >= 0x80 {
                return None;
            }
            *slot = *unit as u8;
        }
        std::str::from_utf8(&buffer[..data.len()]).ok()?
    } else {
        owned = ascii(data)?;
        &owned
    };
    if is_null(text) {
        return Some(Implicit::Null);
    }
    if let Some(value) = boolean(text) {
        return Some(Implicit::Bool(value));
    }
    if is_int(text) {
        return Some(Implicit::Int(int(text)));
    }
    if is_float(text) {
        return Some(Implicit::Float(float(text)));
    }
    if let Some(ms) = timestamp(text) {
        return Some(Implicit::Timestamp(ms));
    }
    (text == "<<").then_some(Implicit::Merge)
}

pub fn is_null(text: &str) -> bool {
    matches!(text, "~" | "null" | "Null" | "NULL")
}

pub fn boolean(text: &str) -> Option<bool> {
    match text {
        "true" | "True" | "TRUE" => Some(true),
        "false" | "False" | "FALSE" => Some(false),
        _ => None,
    }
}

pub fn is_int(data: &str) -> bool {
    let data = data.as_bytes();
    let max = data.len();
    if max == 0 {
        return false;
    }
    let mut index = 0;
    let mut has_digits = false;
    let mut ch = data.get(index).copied();
    if matches!(ch, Some(b'-' | b'+')) {
        index += 1;
        ch = data.get(index).copied();
    }
    if ch == Some(b'0') {
        if index + 1 == max {
            return true;
        }
        index += 1;
        ch = data.get(index).copied();
        let digit: fn(u8) -> bool = match ch {
            Some(b'b') => |c| c == b'0' || c == b'1',
            Some(b'x') => |c| c.is_ascii_hexdigit(),
            _ => |c| (b'0'..=b'7').contains(&c),
        };
        if matches!(ch, Some(b'b' | b'x')) {
            index += 1;
        }
        while index < max {
            let c = data[index];
            ch = Some(c);
            index += 1;
            if c == b'_' {
                continue;
            }
            if !digit(c) {
                return false;
            }
            has_digits = true;
        }
        return has_digits && ch != Some(b'_');
    }
    if ch == Some(b'_') {
        return false;
    }
    while index < max {
        let c = data[index];
        ch = Some(c);
        if c == b'_' {
            index += 1;
            continue;
        }
        if c == b':' {
            break;
        }
        if !c.is_ascii_digit() {
            return false;
        }
        has_digits = true;
        index += 1;
    }
    if !has_digits || ch == Some(b'_') {
        return false;
    }
    if ch != Some(b':') {
        return true;
    }
    sexagesimal_tail(&data[index..])
}

fn sexagesimal_tail(rest: &[u8]) -> bool {
    let mut at = 0;
    if rest.is_empty() {
        return false;
    }
    while at < rest.len() {
        if rest[at] != b':' {
            return false;
        }
        at += 1;
        match (rest.get(at).copied(), rest.get(at + 1).copied()) {
            (Some(b'0'..=b'5'), Some(b'0'..=b'9')) => at += 2,
            (Some(b'0'..=b'9'), _) => at += 1,
            _ => return false,
        }
    }
    true
}

pub fn parse_int(digits: &str, radix: u32) -> f64 {
    let mut number = 0.0f64;
    for c in digits.chars() {
        number = number * radix as f64 + c.to_digit(radix).unwrap_or(0) as f64;
    }
    if number >= 9007199254740992.0 {
        if radix == 10 {
            return digits.parse().unwrap_or(number);
        }
        if radix.is_power_of_two() {
            let mut total = 0.0f64;
            let mut multiplier = 1.0f64;
            for c in digits.chars().rev() {
                if multiplier.is_infinite() {
                    if c != '0' {
                        return f64::INFINITY;
                    }
                } else {
                    total += c.to_digit(radix).unwrap_or(0) as f64 * multiplier;
                }
                multiplier *= radix as f64;
            }
            return total;
        }
    }
    number
}

fn leading_digits(text: &str, radix: u32) -> &str {
    let end = text
        .find(|c: char| !c.is_digit(radix))
        .unwrap_or(text.len());
    &text[..end]
}

fn js_parse_int(text: &str, radix: u32) -> f64 {
    let mut text = text;
    let mut sign = 1.0;
    if let Some(rest) = text.strip_prefix('-') {
        sign = -1.0;
        text = rest;
    } else if let Some(rest) = text.strip_prefix('+') {
        text = rest;
    }
    if radix == 16 {
        if let Some(rest) = text.strip_prefix("0x").or_else(|| text.strip_prefix("0X")) {
            text = rest;
        }
    }
    let digits = leading_digits(text, radix);
    if digits.is_empty() {
        return f64::NAN;
    }
    sign * parse_int(digits, radix)
}

pub fn int(data: &str) -> f64 {
    let mut value: String = data.replace('_', "");
    let mut sign = 1.0;
    if let Some(first) = value.chars().next() {
        if first == '-' || first == '+' {
            if first == '-' {
                sign = -1.0;
            }
            value.remove(0);
        }
    }
    if value == "0" {
        return 0.0;
    }
    if value.starts_with('0') {
        if let Some(binary) = value.strip_prefix("0b") {
            return sign * js_parse_int(binary, 2);
        }
        if value.starts_with("0x") {
            return sign * js_parse_int(&value, 16);
        }
        return sign * js_parse_int(&value, 8);
    }
    if value.contains(':') {
        let digits: Vec<f64> = value
            .split(':')
            .map(|part| js_parse_int(part, 10))
            .rev()
            .collect();
        let mut total = 0.0;
        let mut base = 1.0;
        for digit in digits {
            total += digit * base;
            base *= 60.0;
        }
        return sign * total;
    }
    sign * js_parse_int(&value, 10)
}

pub fn is_float(data: &str) -> bool {
    if data.ends_with('_') {
        return false;
    }
    let bytes = data.as_bytes();
    float_decimal(bytes)
        || float_fraction(bytes)
        || float_sexagesimal(bytes)
        || float_special(bytes)
}

fn digits_or_underscore(bytes: &[u8], mut at: usize) -> usize {
    while at < bytes.len() && (bytes[at].is_ascii_digit() || bytes[at] == b'_') {
        at += 1;
    }
    at
}

fn exponent(bytes: &[u8], at: usize) -> Option<usize> {
    if !matches!(bytes.get(at), Some(b'e' | b'E')) {
        return Some(at);
    }
    let mut next = at + 1;
    if matches!(bytes.get(next), Some(b'-' | b'+')) {
        next += 1;
    }
    let start = next;
    while next < bytes.len() && bytes[next].is_ascii_digit() {
        next += 1;
    }
    (next > start).then_some(next)
}

fn float_decimal(bytes: &[u8]) -> bool {
    let mut at = 0;
    if matches!(bytes.first(), Some(b'-' | b'+')) {
        at += 1;
    }
    match bytes.get(at) {
        Some(b'0') => at += 1,
        Some(b'1'..=b'9') => at = digits_or_underscore(bytes, at + 1),
        _ => return false,
    }
    if bytes.get(at) == Some(&b'.') {
        at = digits_or_underscore(bytes, at + 1);
    }
    exponent(bytes, at) == Some(bytes.len())
}

fn float_fraction(bytes: &[u8]) -> bool {
    if bytes.first() != Some(&b'.') {
        return false;
    }
    let end = digits_or_underscore(bytes, 1);
    end > 1 && exponent(bytes, end) == Some(bytes.len())
}

fn float_sexagesimal(bytes: &[u8]) -> bool {
    let mut at = 0;
    if matches!(bytes.first(), Some(b'-' | b'+')) {
        at += 1;
    }
    if !bytes.get(at).is_some_and(u8::is_ascii_digit) {
        return false;
    }
    at = digits_or_underscore(bytes, at + 1);
    let mut groups = 0;
    while bytes.get(at) == Some(&b':') {
        at += 1;
        match (bytes.get(at).copied(), bytes.get(at + 1).copied()) {
            (Some(b'0'..=b'5'), Some(b'0'..=b'9')) => at += 2,
            (Some(b'0'..=b'9'), _) => at += 1,
            _ => return false,
        }
        groups += 1;
    }
    groups > 0 && bytes.get(at) == Some(&b'.') && digits_or_underscore(bytes, at + 1) == bytes.len()
}

fn float_special(bytes: &[u8]) -> bool {
    let unsigned = match bytes.first() {
        Some(b'-' | b'+') => &bytes[1..],
        _ => bytes,
    };
    matches!(unsigned, b".inf" | b".Inf" | b".INF") || matches!(bytes, b".nan" | b".NaN" | b".NAN")
}

fn parse_float(text: &str) -> f64 {
    text.parse().unwrap_or(f64::NAN)
}

pub fn float(data: &str) -> f64 {
    let mut value = data.replace('_', "").to_ascii_lowercase();
    let sign = if value.starts_with('-') { -1.0 } else { 1.0 };
    if value.starts_with('-') || value.starts_with('+') {
        value.remove(0);
    }
    if value == ".inf" {
        return if sign == 1.0 {
            f64::INFINITY
        } else {
            f64::NEG_INFINITY
        };
    }
    if value == ".nan" {
        return f64::NAN;
    }
    if value.contains(':') {
        let digits: Vec<f64> = value.split(':').map(parse_float).rev().collect();
        let mut total = 0.0;
        let mut base = 1.0;
        for digit in digits {
            total += digit * base;
            base *= 60.0;
        }
        return sign * total;
    }
    sign * parse_float(&value)
}

fn take_digits(bytes: &[u8], at: usize, min: usize, max: usize) -> Option<(f64, usize)> {
    let mut end = at;
    while end < bytes.len() && end - at < max && bytes[end].is_ascii_digit() {
        end += 1;
    }
    if end - at < min {
        return None;
    }
    let value = std::str::from_utf8(&bytes[at..end])
        .ok()?
        .parse::<f64>()
        .ok()?;
    Some((value, end))
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

pub fn date_utc(
    year: f64,
    month: f64,
    day: f64,
    hour: f64,
    minute: f64,
    second: f64,
    ms: f64,
) -> f64 {
    let year = if (0.0..=99.0).contains(&year) {
        1900.0 + year.trunc()
    } else {
        year
    };
    let ym = year + (month / 12.0).floor();
    let mn = month.rem_euclid(12.0);
    let days = days_from_civil(ym as i64, mn as i64 + 1, 1) as f64 + day - 1.0;
    clip(days * 86_400_000.0 + hour * 3_600_000.0 + minute * 60_000.0 + second * 1000.0 + ms)
}

fn clip(time: f64) -> f64 {
    if !time.is_finite() || time.abs() > 8.64e15 {
        f64::NAN
    } else {
        time.trunc() + 0.0
    }
}

pub fn timestamp(data: &str) -> Option<f64> {
    let bytes = data.as_bytes();
    if bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(at, c)| at == 4 || at == 7 || c.is_ascii_digit())
    {
        let year = data[0..4].parse::<f64>().ok()?;
        let month = data[5..7].parse::<f64>().ok()?;
        let day = data[8..10].parse::<f64>().ok()?;
        return Some(date_utc(year, month - 1.0, day, 0.0, 0.0, 0.0, 0.0));
    }
    let (year, at) = take_digits(bytes, 0, 4, 4)?;
    if bytes.get(at) != Some(&b'-') {
        return None;
    }
    let (month, at) = take_digits(bytes, at + 1, 1, 2)?;
    if bytes.get(at) != Some(&b'-') {
        return None;
    }
    let (day, mut at) = take_digits(bytes, at + 1, 1, 2)?;
    match bytes.get(at) {
        Some(b'T' | b't') => at += 1,
        Some(b' ' | b'\t') => {
            while matches!(bytes.get(at), Some(b' ' | b'\t')) {
                at += 1;
            }
        }
        _ => return None,
    }
    let (hour, at) = take_digits(bytes, at, 1, 2)?;
    if bytes.get(at) != Some(&b':') {
        return None;
    }
    let (minute, at) = take_digits(bytes, at + 1, 2, 2)?;
    if bytes.get(at) != Some(&b':') {
        return None;
    }
    let (second, mut at) = take_digits(bytes, at + 1, 2, 2)?;
    let mut fraction = 0.0;
    if bytes.get(at) == Some(&b'.') {
        let start = at + 1;
        at = start;
        while at < bytes.len() && bytes[at].is_ascii_digit() {
            at += 1;
        }
        if at > start {
            let mut digits: String = data[start..at.min(start + 3)].to_string();
            while digits.len() < 3 {
                digits.push('0');
            }
            fraction = digits.parse().ok()?;
        }
    }
    let mut delta = 0.0;
    if at < bytes.len() {
        while matches!(bytes.get(at), Some(b' ' | b'\t')) {
            at += 1;
        }
        match bytes.get(at) {
            Some(b'Z') => at += 1,
            Some(sign @ (b'-' | b'+')) => {
                let negative = *sign == b'-';
                let (tz_hour, next) = take_digits(bytes, at + 1, 1, 2)?;
                at = next;
                let mut tz_minute = 0.0;
                if bytes.get(at) == Some(&b':') {
                    let (value, next) = take_digits(bytes, at + 1, 2, 2)?;
                    tz_minute = value;
                    at = next;
                }
                delta = (tz_hour * 60.0 + tz_minute) * 60_000.0;
                if negative {
                    delta = -delta;
                }
            }
            _ => return None,
        }
        if at != bytes.len() {
            return None;
        }
    }
    let time = date_utc(year, month - 1.0, day, hour, minute, second, fraction);
    Some(if delta != 0.0 {
        clip(time - delta)
    } else {
        time
    })
}

pub fn is_binary(data: &[u16]) -> bool {
    let mut bits = 0usize;
    for unit in data {
        match BASE64.iter().position(|c| *c as u16 == *unit) {
            Some(code) if code > 64 => continue,
            Some(_) => bits += 6,
            None => return false,
        }
    }
    bits.is_multiple_of(8)
}

pub fn binary(data: &[u16]) -> Vec<u8> {
    let input: Vec<u32> = data
        .iter()
        .filter(|unit| !matches!(**unit, 0x0A | 0x0D | 0x3D))
        .map(|unit| BASE64.iter().position(|c| *c as u16 == *unit).unwrap_or(0) as u32)
        .collect();
    let mut bits: u32 = 0;
    let mut out = Vec::new();
    for (index, code) in input.iter().enumerate() {
        if index % 4 == 0 && index > 0 {
            out.extend([(bits >> 16) as u8, (bits >> 8) as u8, bits as u8]);
        }
        bits = (bits << 6) | code;
    }
    match (input.len() % 4) * 6 {
        0 => out.extend([(bits >> 16) as u8, (bits >> 8) as u8, bits as u8]),
        18 => out.extend([(bits >> 10) as u8, (bits >> 2) as u8]),
        12 => out.push((bits >> 4) as u8),
        _ => {}
    }
    out
}

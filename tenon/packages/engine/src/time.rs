fn digits(text: &str, count: usize) -> Option<u32> {
    if text.len() != count || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

pub fn is_date_shape(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
}

pub fn is_clock(text: &str) -> bool {
    let b = text.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && (matches!(b[0], b'0' | b'1') && b[1].is_ascii_digit()
            || b[0] == b'2' && (b'0'..=b'3').contains(&b[1]))
        && (b'0'..=b'5').contains(&b[3])
        && b[4].is_ascii_digit()
}

fn leap(year: u32) -> bool {
    year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400))
}

fn days_in_month(year: u32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap(year) => 29,
        2 => 28,
        _ => 0,
    }
}

pub fn is_real_date(text: &str) -> bool {
    if !is_date_shape(text) {
        return false;
    }
    let (Some(year), Some(month), Some(day)) = (
        digits(&text[0..4], 4),
        digits(&text[5..7], 2),
        digits(&text[8..10], 2),
    ) else {
        return false;
    };
    year >= 100 && (1..=12).contains(&month) && day >= 1 && day <= days_in_month(year, month)
}

const MONTHS: [&str; 12] = [
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const WEEKDAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

fn iso(text: &str) -> bool {
    let (date, rest) = match text.find(['T', 't', ' ']) {
        Some(index) => (&text[..index], Some(&text[index + 1..])),
        None => (text, None),
    };
    let (year, tail) = match date.as_bytes().first() {
        Some(b'+') | Some(b'-') => match digits(date.get(1..7).unwrap_or(""), 6) {
            Some(_) => (true, &date[7..]),
            None => return false,
        },
        _ => match digits(date.get(0..4).unwrap_or(""), 4) {
            Some(_) => (true, &date[4..]),
            None => return false,
        },
    };
    if !year {
        return false;
    }
    let parts: Vec<&str> = if tail.is_empty() {
        Vec::new()
    } else if let Some(stripped) = tail.strip_prefix('-') {
        stripped.split('-').collect()
    } else {
        return false;
    };
    if parts.len() > 2 {
        return false;
    }
    if let Some(month) = parts.first() {
        if !digits(month, 2).is_some_and(|m| (1..=12).contains(&m)) {
            return false;
        }
    }
    if let Some(day) = parts.get(1) {
        if !digits(day, 2).is_some_and(|d| (1..=31).contains(&d)) {
            return false;
        }
    }
    match rest {
        None => true,
        Some(time) => iso_time(time),
    }
}

fn iso_time(text: &str) -> bool {
    let (clock, zone) = match text.find(['Z', 'z', '+', '-']) {
        Some(index) => (&text[..index], Some(&text[index..])),
        None => (text, None),
    };
    let (clock, fraction) = match clock.split_once('.') {
        Some((clock, fraction)) => (clock, Some(fraction)),
        None => (clock, None),
    };
    if fraction.is_some_and(|f| f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    let fields: Vec<&str> = clock.split(':').collect();
    if fields.len() < 2 || fields.len() > 3 || (fraction.is_some() && fields.len() != 3) {
        return false;
    }
    let (Some(hour), Some(minute)) = (digits(fields[0], 2), digits(fields[1], 2)) else {
        return false;
    };
    let second = match fields.get(2) {
        Some(field) => match digits(field, 2) {
            Some(value) => value,
            None => return false,
        },
        None => 0,
    };
    if hour > 24 || minute > 59 || second > 59 {
        return false;
    }
    if hour == 24
        && (minute != 0 || second != 0 || fraction.is_some_and(|f| f.bytes().any(|b| b != b'0')))
    {
        return false;
    }
    match zone {
        None => true,
        Some("Z") | Some("z") => true,
        Some(offset) => offset_valid(&offset[1..]),
    }
}

fn offset_valid(text: &str) -> bool {
    let (hours, minutes) = match text.split_once(':') {
        Some(parts) => parts,
        None if text.len() == 4 => (&text[..2], &text[2..]),
        None => (text, "00"),
    };
    digits(hours, 2).is_some_and(|h| h <= 23) && digits(minutes, 2).is_some_and(|m| m <= 59)
}

fn clock_token(token: &str) -> bool {
    let fields: Vec<&str> = token.split(':').collect();
    if fields.len() < 2 || fields.len() > 3 {
        return false;
    }
    let number =
        |field: &str| (1..=2).contains(&field.len()) && field.bytes().all(|b| b.is_ascii_digit());
    let seconds = fields.get(2).is_none_or(|field| {
        let whole = field.split('.').next().unwrap_or("");
        number(whole) && whole.parse::<u32>().is_ok_and(|s| s <= 59)
    });
    number(fields[0])
        && number(fields[1])
        && fields[0].parse::<u32>().is_ok_and(|h| h <= 24)
        && fields[1].parse::<u32>().is_ok_and(|m| m <= 59)
        && seconds
}

fn zone_token(token: &str) -> bool {
    let upper = token.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "GMT"
            | "UTC"
            | "UT"
            | "Z"
            | "EST"
            | "EDT"
            | "CST"
            | "CDT"
            | "MST"
            | "MDT"
            | "PST"
            | "PDT"
            | "AM"
            | "PM"
    ) {
        return true;
    }
    let offset = upper
        .strip_prefix("GMT")
        .or_else(|| upper.strip_prefix("UTC"))
        .unwrap_or(&upper);
    matches!(offset.as_bytes().first(), Some(b'+') | Some(b'-'))
        && offset.len() > 1
        && offset[1..].bytes().all(|b| b.is_ascii_digit() || b == b':')
}

fn slash_date(token: &str) -> bool {
    let fields: Vec<&str> = token.split('/').collect();
    if fields.len() != 3
        || fields
            .iter()
            .any(|f| f.is_empty() || !f.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    let numbers: Vec<u32> = fields.iter().filter_map(|f| f.parse().ok()).collect();
    if numbers.len() != 3 {
        return false;
    }
    if fields[0].len() == 4 {
        (1..=12).contains(&numbers[1]) && (1..=31).contains(&numbers[2])
    } else {
        (1..=12).contains(&numbers[0]) && (1..=31).contains(&numbers[1])
    }
}

fn legacy(text: &str) -> bool {
    let without_comment = match text.find('(') {
        Some(index) if text.trim_end().ends_with(')') => &text[..index],
        Some(_) => return false,
        None => text,
    };
    let tokens: Vec<&str> = without_comment
        .split(|c: char| c.is_whitespace() || c == ',')
        .filter(|token| !token.is_empty())
        .collect();
    let mut month = false;
    let mut date = false;
    let mut numbers = 0;
    for token in &tokens {
        let lower = token.to_ascii_lowercase();
        if lower.len() >= 3
            && MONTHS.iter().any(|name| lower.starts_with(name))
            && lower.bytes().all(|b| b.is_ascii_alphabetic())
        {
            if month {
                return false;
            }
            month = true;
        } else if lower.len() >= 3
            && WEEKDAYS.iter().any(|name| lower.starts_with(name))
            && lower.bytes().all(|b| b.is_ascii_alphabetic())
        {
        } else if slash_date(token) {
            date = true;
        } else if token.bytes().all(|b| b.is_ascii_digit()) {
            numbers += 1;
        } else if clock_token(token) || zone_token(token) {
        } else {
            return false;
        }
    }
    (month && (1..=2).contains(&numbers)) || (date && numbers == 0)
}

fn canonical(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() == 24
        && is_date_shape(&text[..10])
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':'
        && bytes[19] == b'.'
        && bytes[23] == b'Z'
        && [11, 12, 14, 15, 17, 18, 20, 21, 22]
            .iter()
            .all(|&index| bytes[index].is_ascii_digit())
        && iso(text)
}

pub fn parses_as_date(text: &str) -> bool {
    if canonical(text) {
        return true;
    }
    let trimmed = text.trim();
    !trimmed.is_empty() && (iso(trimmed) || legacy(trimmed))
}

pub fn parse_ms(text: &str) -> Option<f64> {
    let text = text.trim();
    if !iso(text) {
        return None;
    }
    let (date, rest) = match text.find(['T', 't', ' ']) {
        Some(index) => (&text[..index], Some(&text[index + 1..])),
        None => (text, None),
    };
    let (year, tail) = match date.as_bytes()[0] {
        b'+' => (date[1..7].parse::<f64>().ok()?, &date[7..]),
        b'-' => (-date[1..7].parse::<f64>().ok()?, &date[7..]),
        _ => (date[..4].parse::<f64>().ok()?, &date[4..]),
    };
    let mut parts = tail.split('-').skip(1);
    let month = parts.next().map_or(Some(1.0), |m| m.parse::<f64>().ok())?;
    let day = parts.next().map_or(Some(1.0), |d| d.parse::<f64>().ok())?;
    let (mut hour, mut minute, mut second, mut ms, mut offset) = (0.0, 0.0, 0.0, 0.0, 0.0);
    if let Some(time) = rest {
        let (clock, zone) = match time.find(['Z', 'z', '+', '-']) {
            Some(index) => (&time[..index], Some(&time[index..])),
            None => (time, None),
        };
        let (clock, fraction) = clock.split_once('.').unwrap_or((clock, ""));
        let fields: Vec<f64> = clock
            .split(':')
            .map(|field| field.parse::<f64>().ok())
            .collect::<Option<_>>()?;
        hour = fields[0];
        minute = fields[1];
        second = fields.get(2).copied().unwrap_or(0.0);
        ms = format!("{:0<3}", &fraction[..fraction.len().min(3)])
            .parse::<f64>()
            .unwrap_or(0.0);
        if let Some(zone) = zone.filter(|zone| !zone.eq_ignore_ascii_case("z")) {
            let sign = if zone.starts_with('-') { -1.0 } else { 1.0 };
            let digits: String = zone[1..].chars().filter(char::is_ascii_digit).collect();
            let (hours, minutes) = match digits.len() {
                2 => (&digits[..2], "0"),
                _ => (&digits[..2], &digits[2..]),
            };
            offset = sign * (hours.parse::<f64>().ok()? * 60.0 + minutes.parse::<f64>().ok()?);
        }
    }
    if day > f64::from(days_in_month(year.abs() as u32, month as u32)) {
        return None;
    }
    let value = crate::yaml::types::date_utc(year, month - 1.0, day, hour, minute, second, ms)
        - offset * 60_000.0;
    (value.is_finite() && value.abs() <= 8.64e15).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_iso_times_to_milliseconds() {
        assert_eq!(
            parse_ms("2026-12-01T10:00:00.000Z"),
            Some(1_796_119_200_000.0)
        );
        assert_eq!(parse_ms("2026-12-01"), Some(1_796_083_200_000.0));
        assert_eq!(
            parse_ms("2026-12-01T11:00:00.5+01:00"),
            Some(1_796_119_200_500.0)
        );
        assert_eq!(parse_ms("1970-01-01T00:00:00.1234Z"), Some(123.0));
        assert_eq!(parse_ms("hello 2024"), None);
    }

    #[test]
    fn checks_real_dates_like_date_utc() {
        assert!(is_real_date("2024-02-29"));
        assert!(!is_real_date("2023-02-29"));
        assert!(!is_real_date("2024-13-01"));
        assert!(!is_real_date("0024-02-29"));
        assert!(!is_real_date("0100-02-29"));
        assert!(is_real_date("0100-02-28"));
    }

    #[test]
    fn checks_clock_times() {
        assert!(is_clock("00:00"));
        assert!(is_clock("23:59"));
        assert!(is_clock("19:30"));
        assert!(!is_clock("24:00"));
        assert!(!is_clock("9:30"));
        assert!(!is_clock("12:60"));
    }

    #[test]
    fn accepts_timestamps_the_app_writes() {
        for value in [
            "2024-01-01T10:00:00.000Z",
            "2024-01-01T10:00:00Z",
            "2024-01-01T10:00:00+02:00",
            "2024-01-01",
            "2024-01",
            "2024",
            "2024-02-30",
            "+002024-01-01T00:00:00Z",
            "2024-01-01T24:00:00Z",
            "2024-01-01 10:00",
            "Tue, 02 Jan 2024 10:00:00 GMT",
            "Tue Jan 02 2024 10:00:00 GMT+0000 (Coordinated Universal Time)",
            "Jan 2 2024",
            "12/31/2024",
            "2024/01/02 10:00",
        ] {
            assert!(parses_as_date(value), "{value}");
        }
        for value in [
            "",
            "2024-13-01",
            "2024-01-01T25:00",
            "soon",
            "2024-01-01T10:00:00.Z",
            "T10:00",
        ] {
            assert!(!parses_as_date(value), "{value}");
        }
    }
}

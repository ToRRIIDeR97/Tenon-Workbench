#[derive(Debug, PartialEq)]
pub struct Cut {
    pub preview: String,
    pub removed: usize,
    pub bytes: bool,
}

pub fn cut(text: &str, max_lines: f64, max_bytes: f64, tail: bool) -> Option<Cut> {
    let lines: Vec<&str> = text.split('\n').collect();
    let total = text.len();
    if lines.len() as f64 <= max_lines && total as f64 <= max_bytes {
        return None;
    }
    let mut kept = 0usize;
    let mut bytes = 0usize;
    let mut hit = false;
    let mut first = lines.len();
    if tail {
        for index in (0..lines.len()).rev() {
            if kept as f64 >= max_lines {
                break;
            }
            let size = lines[index].len() + usize::from(kept > 0);
            if (bytes + size) as f64 > max_bytes {
                hit = true;
                break;
            }
            kept += 1;
            bytes += size;
            first = index;
        }
    } else {
        first = 0;
        for (index, line) in lines.iter().enumerate() {
            if index as f64 >= max_lines {
                break;
            }
            let size = line.len() + usize::from(index > 0);
            if (bytes + size) as f64 > max_bytes {
                hit = true;
                break;
            }
            kept += 1;
            bytes += size;
        }
    }
    let preview = if kept == 0 {
        String::new()
    } else if tail {
        lines[first..].join("\n")
    } else {
        lines[..kept].join("\n")
    };
    Some(Cut {
        preview,
        removed: if hit { total - bytes } else { lines.len() - kept },
        bytes: hit,
    })
}

pub fn shell_tail(text: &str, max_lines: f64, max_bytes: f64) -> Option<String> {
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.len() as f64 <= max_lines && text.len() as f64 <= max_bytes {
        return None;
    }
    let mut first = lines.len();
    let mut bytes = 0usize;
    for index in (0..lines.len()).rev() {
        let kept = lines.len() - first;
        if kept as f64 >= max_lines {
            break;
        }
        let size = lines[index].len() + usize::from(kept > 0);
        if (bytes + size) as f64 > max_bytes {
            if kept == 0 {
                return Some(last_bytes(lines[index], max_bytes));
            }
            break;
        }
        bytes += size;
        first = index;
    }
    Some(lines[first..].join("\n"))
}

fn last_bytes(line: &str, max_bytes: f64) -> String {
    let start = (line.len() as f64 - max_bytes).max(0.0);
    if start.fract() != 0.0 {
        return String::from_utf8_lossy(&line.as_bytes()[start as usize..]).into_owned();
    }
    let mut start = start as usize;
    while start < line.len() && !line.is_char_boundary(start) {
        start += 1;
    }
    line[start..].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_text_within_limits() {
        assert_eq!(cut("a\nb", 2.0, 10.0, false), None);
    }

    #[test]
    fn cuts_by_lines_and_bytes_from_either_end() {
        let text = "one\ntwo\nthree\nfour";
        assert_eq!(
            cut(text, 2.0, 100.0, false),
            Some(Cut { preview: "one\ntwo".into(), removed: 2, bytes: false })
        );
        assert_eq!(
            cut(text, 2.0, 100.0, true),
            Some(Cut { preview: "three\nfour".into(), removed: 2, bytes: false })
        );
        assert_eq!(
            cut(text, 10.0, 9.0, false),
            Some(Cut { preview: "one\ntwo".into(), removed: 11, bytes: true })
        );
        assert_eq!(
            cut("é\nü", 10.0, 2.0, true),
            Some(Cut { preview: "ü".into(), removed: 3, bytes: true })
        );
        assert_eq!(
            cut("abc", 10.0, 1.0, false),
            Some(Cut { preview: String::new(), removed: 3, bytes: true })
        );
    }

    #[test]
    fn shell_tail_keeps_the_end() {
        assert_eq!(shell_tail("a\nb", 2.0, 10.0), None);
        assert_eq!(shell_tail("one\ntwo\nthree", 2.0, 100.0), Some("two\nthree".into()));
        assert_eq!(shell_tail("one\nabcdef", 5.0, 4.0), Some("cdef".into()));
        assert_eq!(shell_tail("x\naé", 5.0, 1.0), Some("".into()));
    }
}

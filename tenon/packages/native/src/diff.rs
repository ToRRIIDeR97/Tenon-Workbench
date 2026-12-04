use std::ops::Range;

use imara_diff::{Algorithm, Diff, Hunk, InternedInput, Token};
use napi_derive::napi;

#[napi(object)]
pub struct DiffResult {
    pub patch: String,
    pub additions: u32,
    pub deletions: u32,
}

#[napi(object)]
pub struct DiffItem {
    pub file_name: String,
    pub old_text: String,
    pub new_text: String,
    pub context_lines: u32,
}

#[napi(object)]
pub struct DiffBatchResult {
    pub file_name: String,
    pub patch: String,
    pub additions: u32,
    pub deletions: u32,
}

const PATCH_SEPARATOR: &str = "===================================================================";
const NO_NEWLINE_MARKER: &str = "\\ No newline at end of file\n";

pub fn unified(file_name: &str, old_text: &str, new_text: &str, context_lines: u32) -> DiffResult {
    let header =
        format!("Index: {file_name}\n{PATCH_SEPARATOR}\n--- {file_name}\n+++ {file_name}\n");
    if old_text == new_text {
        return DiffResult {
            patch: header,
            additions: 0,
            deletions: 0,
        };
    }

    let input = InternedInput::new(old_text, new_text);
    let diff = Diff::compute(Algorithm::Histogram, &input);
    let changes: Vec<Hunk> = diff.hunks().collect();

    let additions = changes.iter().fold(0u32, |total, hunk| {
        total.saturating_add(hunk.after.end - hunk.after.start)
    });
    let deletions = changes.iter().fold(0u32, |total, hunk| {
        total.saturating_add(hunk.before.end - hunk.before.start)
    });

    let mut patch = header;
    patch.reserve(old_text.len() + new_text.len());
    for group in group_changes(&changes, context_lines) {
        write_hunk(&mut patch, &input, &changes[group], context_lines);
    }

    DiffResult {
        patch,
        additions,
        deletions,
    }
}

fn group_changes(changes: &[Hunk], context_lines: u32) -> Vec<Range<usize>> {
    let mut groups = Vec::new();
    if changes.is_empty() {
        return groups;
    }

    let merge_distance = u64::from(context_lines).saturating_mul(2);
    let mut start = 0usize;
    for index in 1..changes.len() {
        let gap = u64::from(
            changes[index]
                .before
                .start
                .saturating_sub(changes[index - 1].before.end),
        );
        if gap > merge_distance {
            groups.push(start..index);
            start = index;
        }
    }
    groups.push(start..changes.len());
    groups
}

fn write_hunk(patch: &mut String, input: &InternedInput<&str>, group: &[Hunk], context_lines: u32) {
    let (Some(first), Some(last)) = (group.first(), group.last()) else {
        return;
    };

    let context = u64::from(context_lines);
    let old_start = expand_start(first.before.start, context);
    let old_end = expand_end(last.before.end, input.before.len(), context);
    let new_start = expand_start(first.after.start, context);
    let new_end = expand_end(last.after.end, input.after.len(), context);

    patch.push_str("@@ -");
    push_range(patch, old_start, old_end - old_start);
    patch.push_str(" +");
    push_range(patch, new_start, new_end - new_start);
    patch.push_str(" @@\n");

    let mut old_position = old_start;
    let mut new_position = new_start;

    for change in group {
        let change_old_start = change.before.start as usize;
        while old_position < change_old_start {
            push_line(patch, ' ', old_line(input, old_position));
            old_position += 1;
            new_position += 1;
        }

        let change_old_end = change.before.end as usize;
        while old_position < change_old_end {
            push_line(patch, '-', old_line(input, old_position));
            old_position += 1;
        }

        let change_new_end = change.after.end as usize;
        while new_position < change_new_end {
            push_line(patch, '+', new_line(input, new_position));
            new_position += 1;
        }
    }

    while old_position < old_end {
        push_line(patch, ' ', old_line(input, old_position));
        old_position += 1;
    }
}

fn expand_start(position: u32, context: u64) -> usize {
    u64::from(position).saturating_sub(context) as usize
}

fn expand_end(position: u32, length: usize, context: u64) -> usize {
    let position = u64::from(position);
    let available = length as u64 - position;
    (position + available.min(context)) as usize
}

fn push_range(patch: &mut String, start: usize, lines: usize) {
    let display_start = if lines == 0 { start } else { start + 1 };
    patch.push_str(&display_start.to_string());
    patch.push(',');
    patch.push_str(&lines.to_string());
}

fn push_line(patch: &mut String, prefix: char, line: &str) {
    patch.push(prefix);
    match line.strip_suffix('\n') {
        Some(content) => {
            patch.push_str(content);
            patch.push('\n');
        }
        None => {
            patch.push_str(line);
            patch.push('\n');
            patch.push_str(NO_NEWLINE_MARKER);
        }
    }
}

fn old_line<'a>(input: &InternedInput<&'a str>, index: usize) -> &'a str {
    token_text(input, input.before[index])
}

fn new_line<'a>(input: &InternedInput<&'a str>, index: usize) -> &'a str {
    token_text(input, input.after[index])
}

fn token_text<'a>(input: &InternedInput<&'a str>, token: Token) -> &'a str {
    input.interner[token]
}

#[cfg(test)]
mod tests {
    use super::{unified, DiffItem, DiffResult, NO_NEWLINE_MARKER};

    const HEADER: &str = "Index: file.ts\n===================================================================\n--- file.ts\n+++ file.ts\n";

    fn diff(old_text: &str, new_text: &str, context_lines: u32) -> DiffResult {
        unified("file.ts", old_text, new_text, context_lines)
    }

    #[test]
    fn identical_text_returns_header_only() {
        let result = diff("same\ncontent\n", "same\ncontent\n", 4);
        assert_eq!(result.patch, HEADER);
        assert_eq!(result.additions, 0);
        assert_eq!(result.deletions, 0);
    }

    #[test]
    fn empty_texts_return_header_only() {
        let result = diff("", "", 4);
        assert_eq!(result.patch, HEADER);
        assert_eq!(result.additions, 0);
        assert_eq!(result.deletions, 0);
    }

    #[test]
    fn replacement_matches_the_javascript_patch_shape() {
        let result = diff("one\ntwo\nthree\n", "one\nTWO\nthree\nfour\n", 4);
        assert_eq!(
            result.patch,
            format!("{HEADER}@@ -1,3 +1,4 @@\n one\n-two\n+TWO\n three\n+four\n")
        );
        assert_eq!(result.additions, 2);
        assert_eq!(result.deletions, 1);
    }

    #[test]
    fn additions_into_empty_file() {
        let result = diff("", "first\nsecond\n", 4);
        assert_eq!(
            result.patch,
            format!("{HEADER}@@ -0,0 +1,2 @@\n+first\n+second\n")
        );
        assert_eq!(result.additions, 2);
        assert_eq!(result.deletions, 0);
    }

    #[test]
    fn deletions_into_empty_file() {
        let result = diff("first\nsecond\n", "", 4);
        assert_eq!(
            result.patch,
            format!("{HEADER}@@ -1,2 +0,0 @@\n-first\n-second\n")
        );
        assert_eq!(result.additions, 0);
        assert_eq!(result.deletions, 2);
    }

    #[test]
    fn insertion_at_start_uses_zero_start() {
        let result = diff("a\n", "x\na\n", 0);
        assert_eq!(result.patch, format!("{HEADER}@@ -0,0 +1,1 @@\n+x\n"));
        assert_eq!(result.additions, 1);
        assert_eq!(result.deletions, 0);
    }

    #[test]
    fn deletion_at_start_uses_previous_start() {
        let result = diff("a\nb\n", "b\n", 0);
        assert_eq!(result.patch, format!("{HEADER}@@ -1,1 +0,0 @@\n-a\n"));
        assert_eq!(result.additions, 0);
        assert_eq!(result.deletions, 1);
    }

    #[test]
    fn missing_trailing_newline_is_marked() {
        let result = diff("a\n", "a", 4);
        assert_eq!(
            result.patch,
            format!("{HEADER}@@ -1,1 +1,1 @@\n-a\n+a\n{NO_NEWLINE_MARKER}")
        );
        assert_eq!(result.additions, 1);
        assert_eq!(result.deletions, 1);
    }

    #[test]
    fn missing_trailing_newline_is_marked_for_context() {
        let result = diff("X\na\nb", "Y\na\nb", 2);
        assert_eq!(
            result.patch,
            format!("{HEADER}@@ -1,3 +1,3 @@\n-X\n+Y\n a\n b\n{NO_NEWLINE_MARKER}")
        );
    }

    #[test]
    fn crlf_and_lf_lines_are_distinct() {
        let result = diff("a\r\nb\r\n", "a\nb\n", 4);
        assert_eq!(
            result.patch,
            format!("{HEADER}@@ -1,2 +1,2 @@\n-a\r\n-b\r\n+a\n+b\n")
        );
        assert_eq!(result.additions, 2);
        assert_eq!(result.deletions, 2);
    }

    #[test]
    fn identical_crlf_text_returns_header_only() {
        let result = diff("a\r\nb\r\n", "a\r\nb\r\n", 4);
        assert_eq!(result.patch, HEADER);
    }

    #[test]
    fn context_merges_nearby_changes() {
        let old = "1\n2\n3\n4\n5\n6\n7\n8\n";
        let new = "1\n2\nX\n4\n5\nY\n7\n8\n";
        let merged = diff(old, new, 1);
        assert_eq!(merged.patch.matches("@@ -").count(), 1);
        assert!(merged.patch.contains("@@ -2,6 +2,6 @@\n"));
        assert_eq!(merged.additions, 2);
        assert_eq!(merged.deletions, 2);

        let split = diff(old, new, 0);
        assert_eq!(split.patch.matches("@@ -").count(), 2);
        assert!(split.patch.contains("@@ -3,1 +3,1 @@\n"));
        assert!(split.patch.contains("@@ -6,1 +6,1 @@\n"));
    }

    #[test]
    fn full_context_sentinel_keeps_one_hunk() {
        let old = (1..=40)
            .map(|line| format!("line {line}\n"))
            .collect::<String>();
        let new = old.replace("line 20\n", "line twenty\n");
        let result = diff(&old, &new, u32::MAX);
        assert_eq!(result.patch.matches("@@ -").count(), 1);
        assert!(result.patch.contains("@@ -1,40 +1,40 @@\n"));
        assert!(result.patch.contains("-line 20\n+line twenty\n"));
        assert_eq!(result.additions, 1);
        assert_eq!(result.deletions, 1);
    }

    #[test]
    fn unicode_lines_are_supported() {
        let result = diff("préface\n🙂\nfin\n", "préface\n🚀\nfin\n", 4);
        assert_eq!(
            result.patch,
            format!("{HEADER}@@ -1,3 +1,3 @@\n préface\n-🙂\n+🚀\n fin\n")
        );
        assert_eq!(result.additions, 1);
        assert_eq!(result.deletions, 1);
    }

    #[test]
    fn batch_preserves_order_and_results() {
        let items = vec![
            DiffItem {
                file_name: "a.ts".into(),
                old_text: "a\n".into(),
                new_text: "b\n".into(),
                context_lines: 4,
            },
            DiffItem {
                file_name: "b.ts".into(),
                old_text: "".into(),
                new_text: "created\n".into(),
                context_lines: 4,
            },
            DiffItem {
                file_name: "c.ts".into(),
                old_text: "same\n".into(),
                new_text: "same\n".into(),
                context_lines: u32::MAX,
            },
        ];
        let results = crate::diff_batch(items);
        assert_eq!(
            results
                .iter()
                .map(|item| item.file_name.as_str())
                .collect::<Vec<_>>(),
            vec!["a.ts", "b.ts", "c.ts"]
        );
        assert_eq!(results[0].additions, 1);
        assert_eq!(results[0].deletions, 1);
        assert_eq!(results[1].additions, 1);
        assert_eq!(results[1].deletions, 0);
        assert_eq!(results[2].patch, "Index: c.ts\n===================================================================\n--- c.ts\n+++ c.ts\n");
        assert_eq!(results[2].additions, 0);
        assert_eq!(results[2].deletions, 0);
    }
}

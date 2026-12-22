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

pub fn unified(file_name: &str, old_text: &str, new_text: &str, context_lines: u32) -> DiffResult {
    let diff = tenon_engine::diff::unified(file_name, old_text, new_text, context_lines);
    DiffResult {
        patch: diff.patch,
        additions: diff.additions,
        deletions: diff.deletions,
    }
}

#[cfg(test)]
mod tests {
    use super::DiffItem;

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

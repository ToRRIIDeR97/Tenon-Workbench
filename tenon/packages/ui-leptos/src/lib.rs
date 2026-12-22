mod action_rows;
mod activity_rows;
mod agenda_rows;
mod agent_write_rows;
mod backlink_rows;
mod calendar_month;
mod github_rows;
mod grant_rows;
mod harness;
mod hub_rows;
mod need_rows;
mod overview_rows;
mod page_tiles;
mod plan_rows;
mod project_card;
mod project_rows;
mod queue_rows;
mod review_rows;
mod routine_rows;
mod run_rows;
mod section_links;
mod task_rows;
mod session_rows;
mod today_rows;
mod usage_composition;
mod usage_days;
mod usage_rows;
mod vault_rows;
mod version_rows;
mod widget_rows;
mod write_preview;

use js_sys::{Function, JsString, Number, Object, Reflect};
use wasm_bindgen::prelude::*;

pub use agent_write_rows::AgentWriteRows;
pub use action_rows::CommandActionRows;
pub use activity_rows::HubActivityRows;
pub use agenda_rows::CalendarAgenda;
pub use backlink_rows::BacklinkRows;
pub use calendar_month::CalendarMonth;
pub use github_rows::GithubTaskRows;
pub use grant_rows::GrantRows;
pub use hub_rows::{HubAgentRows, HubCrewCards, HubProjectRows};
pub use need_rows::HubNeedRows;
pub use overview_rows::OverviewRows;
pub use page_tiles::PageTiles;
pub use plan_rows::PlanRows;
pub use project_card::ProjectCardDetails;
pub use project_rows::ProjectRows;
pub use queue_rows::ApprovalQueueRows;
pub use review_rows::ReviewRows;
pub use routine_rows::RoutineRows;
pub use run_rows::RunRows;
pub use section_links::SectionLinks;
pub use task_rows::CalendarTaskRows;
pub use session_rows::SessionRows;
pub use today_rows::TodayRows;
pub use usage_composition::UsageComposition;
pub use usage_days::UsageDayBars;
pub use usage_rows::UsageThreadRows;
pub use vault_rows::VaultRows;
pub use version_rows::VersionRows;
pub use widget_rows::WidgetStatusRows;
pub use write_preview::AgentWritePreview;

#[derive(Clone)]
pub(crate) struct Translate(Function);

impl Translate {
    pub(crate) fn text(&self, key: &str, params: &[(&str, &str)]) -> String {
        let object = Object::new();
        for (name, value) in params {
            let _ = Reflect::set(&object, &JsValue::from_str(name), &JsValue::from_str(value));
        }
        self.0
            .call2(&JsValue::NULL, &JsValue::from_str(key), &object)
            .ok()
            .and_then(|value| value.as_string())
            .unwrap_or_default()
    }
}

pub(crate) fn trim(value: &str) -> String {
    String::from(JsString::from(value).trim())
}

pub(crate) fn number(value: f64) -> String {
    String::from(
        Number::from(value)
            .to_string_with_radix(10)
            .unwrap_or_else(|_| JsString::from("")),
    )
}

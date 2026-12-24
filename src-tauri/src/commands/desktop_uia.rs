//! Windows UI Automation: read and operate the controls of one observed window without the
//! user's mouse, keyboard or focus. Element names and values are untrusted application data.
use super::desktop_target::{self as target, WindowTarget};
use super::execution::{admit, ExecutionLease, ExecutionPermit};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use windows::core::{Interface, BSTR};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT,
    COINIT_MULTITHREADED, SAFEARRAY,
};
use windows::Win32::System::Ole::{
    SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
    SafeArrayUnaccessData,
};
use windows::Win32::UI::Accessibility::*;

const VALID_FOR: Duration = Duration::from_secs(90);
const WALK_BUDGET: Duration = Duration::from_secs(6);
const MAX_VISITED: usize = 4_000;
const MAX_TEXT: usize = 500;
const UNCONFIRMED: &str = "desktop_control_delivery_unconfirmed_do_not_repeat_without_observation";

/// Balanced COM initialization for one blocking worker.
pub(super) struct Apartment(bool);
impl Apartment {
    pub(super) fn enter(kind: COINIT) -> Self {
        // An existing different apartment stays usable; only our own success is undone.
        Self(unsafe { CoInitializeEx(None, kind) }.is_ok())
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        if self.0 {
            unsafe { CoUninitialize() };
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Identity {
    runtime_id: Vec<i32>,
    role: &'static str,
    name: String,
}
#[derive(Clone)]
struct Observation {
    execution: ExecutionPermit,
    created: Instant,
    revision: u64,
    target: WindowTarget,
    nodes: Vec<Identity>,
}
static OBSERVATIONS: OnceLock<Mutex<HashMap<String, Observation>>> = OnceLock::new();

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Node {
    #[serde(rename = "ref")]
    reference: String,
    role: &'static str,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<&'static str>,
    actions: Vec<&'static str>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    disabled: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    focused: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    password: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    offscreen: bool,
    /// x, y, width, height in native desktop pixels.
    bounds: [i32; 4],
}

struct Client {
    // Fields drop in order: every COM pointer is released before the apartment closes.
    cache: IUIAutomationCacheRequest,
    controls: IUIAutomationCondition,
    automation: IUIAutomation,
    _apartment: Apartment,
}

fn failure(error: windows::core::Error, uncertain: bool) -> String {
    let code = error.code().0 as u32;
    match code {
        UIA_E_ELEMENTNOTAVAILABLE => "desktop_accessibility_target_changed",
        UIA_E_ELEMENTNOTENABLED => "desktop_accessibility_target_disabled",
        UIA_E_NOTSUPPORTED | UIA_E_INVALIDOPERATION => "desktop_accessibility_action_unsupported",
        0x8007_0005 => "desktop_control_target_elevated",
        _ if uncertain => UNCONFIRMED,
        _ => "desktop_accessibility_unavailable",
    }
    .into()
}

fn clip(text: String, max: usize) -> String {
    if text.chars().count() <= max {
        return text;
    }
    text.chars().take(max).chain(['…']).collect()
}

fn runtime_id(array: *mut SAFEARRAY) -> Option<Vec<i32>> {
    if array.is_null() {
        return None;
    }
    // SAFETY: UI Automation returns an owned one-dimensional VT_I4 array.
    unsafe {
        let ids = (|| {
            let lower = SafeArrayGetLBound(array, 1).ok()?;
            let upper = SafeArrayGetUBound(array, 1).ok()?;
            let length = usize::try_from(i64::from(upper) - i64::from(lower) + 1).ok()?;
            if length == 0 || length > 64 {
                return None;
            }
            let mut data = std::ptr::null_mut();
            SafeArrayAccessData(array, &mut data).ok()?;
            let ids = std::slice::from_raw_parts(data.cast::<i32>(), length).to_vec();
            let _ = SafeArrayUnaccessData(array);
            Some(ids)
        })();
        let _ = SafeArrayDestroy(array);
        ids
    }
}

fn role(control: UIA_CONTROLTYPE_ID) -> &'static str {
    #[allow(non_upper_case_globals)]
    match control {
        UIA_ButtonControlTypeId => "button",
        UIA_CalendarControlTypeId => "calendar",
        UIA_CheckBoxControlTypeId => "checkbox",
        UIA_ComboBoxControlTypeId => "combobox",
        UIA_EditControlTypeId => "edit",
        UIA_HyperlinkControlTypeId => "link",
        UIA_ImageControlTypeId => "image",
        UIA_ListItemControlTypeId => "listitem",
        UIA_ListControlTypeId => "list",
        UIA_MenuControlTypeId => "menu",
        UIA_MenuBarControlTypeId => "menubar",
        UIA_MenuItemControlTypeId => "menuitem",
        UIA_ProgressBarControlTypeId => "progressbar",
        UIA_RadioButtonControlTypeId => "radio",
        UIA_ScrollBarControlTypeId => "scrollbar",
        UIA_SliderControlTypeId => "slider",
        UIA_SpinnerControlTypeId => "spinner",
        UIA_StatusBarControlTypeId => "statusbar",
        UIA_TabControlTypeId => "tablist",
        UIA_TabItemControlTypeId => "tab",
        UIA_TextControlTypeId => "text",
        UIA_ToolBarControlTypeId => "toolbar",
        UIA_ToolTipControlTypeId => "tooltip",
        UIA_TreeControlTypeId => "tree",
        UIA_TreeItemControlTypeId => "treeitem",
        UIA_GroupControlTypeId => "group",
        UIA_DataGridControlTypeId => "grid",
        UIA_DataItemControlTypeId => "dataitem",
        UIA_DocumentControlTypeId => "document",
        UIA_SplitButtonControlTypeId => "splitbutton",
        UIA_WindowControlTypeId => "window",
        UIA_PaneControlTypeId => "pane",
        UIA_HeaderControlTypeId => "header",
        UIA_HeaderItemControlTypeId => "headeritem",
        UIA_TableControlTypeId => "table",
        UIA_TitleBarControlTypeId => "titlebar",
        UIA_SeparatorControlTypeId => "separator",
        _ => "control",
    }
}

fn flag(element: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> bool {
    unsafe { element.GetCachedPropertyValue(id) }
        .ok()
        .and_then(|value| bool::try_from(&value).ok())
        .unwrap_or(false)
}
fn number(element: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> Option<i32> {
    i32::try_from(&unsafe { element.GetCachedPropertyValue(id) }.ok()?).ok()
}
fn string(element: &IUIAutomationElement, id: UIA_PROPERTY_ID) -> String {
    unsafe { element.GetCachedPropertyValue(id) }
        .ok()
        .and_then(|value| BSTR::try_from(&value).ok())
        .map(|value| value.to_string())
        .unwrap_or_default()
}

impl Client {
    fn new() -> Result<Self, String> {
        let apartment = Apartment::enter(COINIT_MULTITHREADED);
        let unavailable = |_| "desktop_accessibility_unavailable".to_string();
        unsafe {
            let automation: IUIAutomation =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                    .map_err(unavailable)?;
            if let Ok(options) = automation.cast::<IUIAutomation2>() {
                // Patterns must neither steal the user's focus nor hang on a frozen program.
                let _ = options.SetAutoSetFocus(false);
                let _ = options.SetConnectionTimeout(2_000);
                let _ = options.SetTransactionTimeout(3_000);
            }
            let cache = automation.CreateCacheRequest().map_err(unavailable)?;
            for property in [
                UIA_NamePropertyId,
                UIA_ControlTypePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsEnabledPropertyId,
                UIA_IsOffscreenPropertyId,
                UIA_IsPasswordPropertyId,
                UIA_HasKeyboardFocusPropertyId,
                UIA_IsKeyboardFocusablePropertyId,
                UIA_IsInvokePatternAvailablePropertyId,
                UIA_IsValuePatternAvailablePropertyId,
                UIA_IsRangeValuePatternAvailablePropertyId,
                UIA_IsTogglePatternAvailablePropertyId,
                UIA_IsSelectionItemPatternAvailablePropertyId,
                UIA_IsExpandCollapsePatternAvailablePropertyId,
                UIA_IsScrollItemPatternAvailablePropertyId,
                UIA_IsScrollPatternAvailablePropertyId,
                UIA_IsTextPatternAvailablePropertyId,
                UIA_ValueValuePropertyId,
                UIA_ValueIsReadOnlyPropertyId,
                UIA_RangeValueValuePropertyId,
                UIA_RangeValueIsReadOnlyPropertyId,
                UIA_ToggleToggleStatePropertyId,
                UIA_SelectionItemIsSelectedPropertyId,
                UIA_ExpandCollapseExpandCollapseStatePropertyId,
                UIA_ScrollVerticallyScrollablePropertyId,
                UIA_LegacyIAccessibleDefaultActionPropertyId,
            ] {
                cache.AddProperty(property).map_err(unavailable)?;
            }
            let controls = automation.ControlViewCondition().map_err(unavailable)?;
            Ok(Self {
                cache,
                controls,
                automation,
                _apartment: apartment,
            })
        }
    }

    fn root(&self, window: u64) -> Result<IUIAutomationElement, String> {
        unsafe {
            self.automation
                .ElementFromHandleBuildCache(HWND(window as usize as *mut _), &self.cache)
        }
        .map_err(|error| failure(error, false))
    }

    /// Reading order. The visitor returns false to stop. The result tells whether every
    /// reachable control was visited within the budget.
    fn walk(
        &self,
        root: IUIAutomationElement,
        lease: &ExecutionLease,
        mut visit: impl FnMut(&IUIAutomationElement) -> bool,
    ) -> Result<bool, String> {
        let deadline = Instant::now() + WALK_BUDGET;
        let mut pending = vec![root];
        let mut visited = 0;
        while let Some(element) = pending.pop() {
            lease.check()?;
            if visited >= MAX_VISITED || Instant::now() >= deadline {
                return Ok(false);
            }
            visited += 1;
            if !visit(&element) {
                return Ok(false);
            }
            // A control may vanish between two calls; the rest of the window stays readable.
            let Ok(children) = (unsafe {
                element.FindAllBuildCache(TreeScope_Children, &self.controls, &self.cache)
            }) else {
                continue;
            };
            let count = unsafe { children.Length() }.unwrap_or(0);
            for index in (0..count.min(MAX_VISITED as i32)).rev() {
                if let Ok(child) = unsafe { children.GetElement(index) } {
                    pending.push(child);
                }
            }
        }
        Ok(true)
    }

    fn describe(&self, element: &IUIAutomationElement) -> Option<(Identity, Node)> {
        unsafe {
            let role = role(element.CachedControlType().ok()?);
            let full_name = element.CachedName().unwrap_or_default().to_string();
            let name = clip(full_name.trim().to_owned(), 200);
            let RECT {
                left,
                top,
                right,
                bottom,
            } = element.CachedBoundingRectangle().unwrap_or_default();
            let password = element
                .CachedIsPassword()
                .is_ok_and(|value| value.as_bool());
            let mut actions = Vec::new();
            let mut value = None;
            if flag(element, UIA_IsInvokePatternAvailablePropertyId)
                || !string(element, UIA_LegacyIAccessibleDefaultActionPropertyId).is_empty()
            {
                actions.push("invoke");
            }
            if flag(element, UIA_IsValuePatternAvailablePropertyId) {
                if !flag(element, UIA_ValueIsReadOnlyPropertyId) {
                    actions.push("set_text");
                }
                if !password {
                    value = Some(string(element, UIA_ValueValuePropertyId));
                }
            } else if flag(element, UIA_IsRangeValuePatternAvailablePropertyId) {
                if !flag(element, UIA_RangeValueIsReadOnlyPropertyId) {
                    actions.push("set_text");
                }
                value = element
                    .GetCachedPropertyValue(UIA_RangeValueValuePropertyId)
                    .ok()
                    .and_then(|value| f64::try_from(&value).ok())
                    .map(|value| value.to_string());
            }
            if value.as_deref().unwrap_or("").is_empty()
                && !password
                && matches!(role, "document" | "edit")
                && flag(element, UIA_IsTextPatternAvailablePropertyId)
            {
                value = element
                    .GetCurrentPatternAs::<IUIAutomationTextPattern>(UIA_TextPatternId)
                    .and_then(|pattern| pattern.DocumentRange())
                    .and_then(|range| range.GetText(MAX_TEXT as i32 + 1))
                    .ok()
                    .map(|text| text.to_string());
            }
            let mut state = None;
            if flag(element, UIA_IsTogglePatternAvailablePropertyId) {
                actions.push("toggle");
                state = match number(element, UIA_ToggleToggleStatePropertyId) {
                    Some(0) => Some("off"),
                    Some(1) => Some("on"),
                    _ => Some("mixed"),
                };
            }
            if flag(element, UIA_IsSelectionItemPatternAvailablePropertyId) {
                actions.push("select");
                if flag(element, UIA_SelectionItemIsSelectedPropertyId) {
                    state = Some("selected");
                }
            }
            if flag(element, UIA_IsExpandCollapsePatternAvailablePropertyId) {
                match number(element, UIA_ExpandCollapseExpandCollapseStatePropertyId) {
                    Some(0) => {
                        actions.push("expand");
                        state = state.or(Some("collapsed"));
                    }
                    Some(1) | Some(2) => {
                        actions.push("collapse");
                        state = state.or(Some("expanded"));
                    }
                    _ => {}
                }
            }
            if flag(element, UIA_IsScrollPatternAvailablePropertyId)
                && flag(element, UIA_ScrollVerticallyScrollablePropertyId)
            {
                actions.extend(["scroll_up", "scroll_down"]);
            }
            if flag(element, UIA_IsScrollItemPatternAvailablePropertyId) {
                actions.push("scroll_into_view");
            }
            if flag(element, UIA_IsKeyboardFocusablePropertyId) {
                actions.push("focus");
            }
            Some((
                Identity {
                    runtime_id: runtime_id(element.GetRuntimeId().ok()?)?,
                    role,
                    name: full_name,
                },
                Node {
                    reference: String::new(),
                    role,
                    name,
                    value: value
                        .map(|text| clip(text, MAX_TEXT))
                        .filter(|text| !text.is_empty()),
                    state,
                    actions,
                    disabled: !element.CachedIsEnabled().is_ok_and(|value| value.as_bool()),
                    focused: element
                        .CachedHasKeyboardFocus()
                        .is_ok_and(|value| value.as_bool()),
                    password,
                    offscreen: element
                        .CachedIsOffscreen()
                        .is_ok_and(|value| value.as_bool()),
                    bounds: [
                        left,
                        top,
                        right.saturating_sub(left),
                        bottom.saturating_sub(top),
                    ],
                },
            ))
        }
    }

    fn find(
        &self,
        window: u64,
        expected: &Identity,
        lease: &ExecutionLease,
    ) -> Result<IUIAutomationElement, String> {
        let mut found = None;
        self.walk(self.root(window)?, lease, |element| {
            let same = unsafe { element.GetRuntimeId() }
                .ok()
                .and_then(runtime_id)
                .is_some_and(|id| id == expected.runtime_id);
            if same {
                found = Some(element.clone());
            }
            !same
        })?;
        let element = found.ok_or("desktop_accessibility_target_changed")?;
        let (current, _) = self
            .describe(&element)
            .ok_or("desktop_accessibility_target_changed")?;
        // Providers may recycle an identifier. Role and label must still be the observed ones.
        if current != *expected {
            return Err("desktop_accessibility_target_changed".into());
        }
        Ok(element)
    }
}

/// Layout containers without a label or an action only cost the model context.
fn relevant(node: &Node) -> bool {
    let operable = node.actions.iter().any(|action| *action != "focus");
    if matches!(node.role, "scrollbar" | "separator" | "titlebar") {
        return false;
    }
    operable || node.value.is_some() || (!node.name.is_empty() && node.role != "pane")
}

fn matches_query(node: &Node, words: &[String]) -> bool {
    let text = format!(
        "{} {} {}",
        node.role,
        node.name,
        node.value.as_deref().unwrap_or("")
    )
    .to_lowercase();
    words.iter().all(|word| text.contains(word.as_str()))
}

pub(super) struct Request {
    pub window_id: Option<u64>,
    pub max_nodes: usize,
    pub offset: usize,
    pub query: Option<String>,
}

pub(super) fn observe(execution: ExecutionPermit, request: Request) -> Result<Value, String> {
    if request.max_nodes == 0 || request.max_nodes > 300 || request.offset > MAX_VISITED {
        return Err("desktop_accessibility_limit_invalid".into());
    }
    let _input = target::lock_input()?;
    let lease = admit(&execution, false)?;
    let revision = super::desktop_control::config()?.revision;
    let window = target::read_semantic_target(request.window_id)?;
    super::desktop_control::check_target(&window)?;
    super::desktop_control::activity(&window, None, Some(&execution))?;
    let words: Vec<String> = request
        .query
        .as_deref()
        .unwrap_or("")
        .to_lowercase()
        .split_whitespace()
        .map(str::to_owned)
        .collect();
    let client = Client::new()?;
    let mut identities = Vec::new();
    let mut nodes = Vec::new();
    let mut matched = 0usize;
    let complete = client.walk(client.root(window.window_id)?, &lease, |element| {
        let Some((identity, mut node)) = client.describe(element) else {
            return true;
        };
        if !relevant(&node) || (node.offscreen && words.is_empty()) || !matches_query(&node, &words)
        {
            return true;
        }
        matched += 1;
        if matched <= request.offset {
            return true;
        }
        if nodes.len() >= request.max_nodes {
            return false;
        }
        node.reference = format!("e{}", nodes.len() + 1);
        identities.push(identity);
        nodes.push(node);
        true
    })?;
    lease.check()?;
    let id = uuid::Uuid::new_v4().to_string();
    let mut entries = OBSERVATIONS
        .get_or_init(Mutex::default)
        .lock()
        .map_err(|_| "desktop_accessibility_busy")?;
    entries.retain(|_, item| item.created.elapsed() < VALID_FOR);
    if entries.len() >= 64 {
        entries.clear();
    }
    let more = matched > request.offset + nodes.len();
    entries.insert(
        id.clone(),
        Observation {
            execution,
            created: Instant::now(),
            revision,
            target: window.clone(),
            nodes: identities,
        },
    );
    Ok(json!({
        "observationId": id,
        "backend": "uia",
        "windowId": window.window_id,
        "expiresInMs": VALID_FOR.as_millis() as u64,
        "nextOffset": more.then_some(request.offset + nodes.len()),
        "truncated": !complete,
        "nodes": nodes,
    }))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Operation {
    Invoke,
    SetText,
    Toggle,
    Select,
    Expand,
    Collapse,
    ScrollUp,
    ScrollDown,
    ScrollIntoView,
    Focus,
}

fn perform(
    element: &IUIAutomationElement,
    operation: Operation,
    value: Option<&str>,
) -> Result<(), String> {
    unsafe {
        let unsupported =
            |_: windows::core::Error| "desktop_accessibility_action_unsupported".to_string();
        let done = |result: windows::core::Result<()>| result.map_err(|e| failure(e, true));
        match operation {
            Operation::Invoke => {
                if let Ok(pattern) =
                    element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                {
                    return done(pattern.Invoke());
                }
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                        UIA_LegacyIAccessiblePatternId,
                    )
                    .map_err(unsupported)?;
                done(pattern.DoDefaultAction())
            }
            Operation::SetText => {
                let value = value.ok_or("desktop_accessibility_value_missing")?;
                if let Ok(pattern) =
                    element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                {
                    if pattern.CurrentIsReadOnly().is_ok_and(|v| v.as_bool()) {
                        return Err("desktop_control_read_only".into());
                    }
                    return done(pattern.SetValue(&BSTR::from(value)));
                }
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationRangeValuePattern>(UIA_RangeValuePatternId)
                    .map_err(unsupported)?;
                let number = value
                    .trim()
                    .replace(',', ".")
                    .parse::<f64>()
                    .ok()
                    .filter(|number| number.is_finite())
                    .ok_or("desktop_accessibility_value_invalid")?;
                done(pattern.SetValue(number))
            }
            Operation::Toggle => done(
                element
                    .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                    .map_err(unsupported)?
                    .Toggle(),
            ),
            Operation::Select => done(
                element
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
                    .map_err(unsupported)?
                    .Select(),
            ),
            Operation::Expand | Operation::Collapse => {
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                        UIA_ExpandCollapsePatternId,
                    )
                    .map_err(unsupported)?;
                done(if operation == Operation::Expand {
                    pattern.Expand()
                } else {
                    pattern.Collapse()
                })
            }
            Operation::ScrollUp | Operation::ScrollDown => {
                let pattern = element
                    .GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
                    .map_err(unsupported)?;
                let amount = if operation == Operation::ScrollUp {
                    ScrollAmount_LargeDecrement
                } else {
                    ScrollAmount_LargeIncrement
                };
                done(pattern.Scroll(ScrollAmount_NoAmount, amount))
            }
            Operation::ScrollIntoView => done(
                element
                    .GetCurrentPatternAs::<IUIAutomationScrollItemPattern>(UIA_ScrollItemPatternId)
                    .map_err(unsupported)?
                    .ScrollIntoView(),
            ),
            Operation::Focus => done(element.SetFocus()),
        }
    }
}

pub(super) fn action(
    execution: &ExecutionPermit,
    observation_id: &str,
    reference: &str,
    operation: Operation,
    value: Option<&str>,
) -> Result<Value, String> {
    if value.is_some_and(|value| value.len() > 50_000 || value.contains('\0')) {
        return Err("desktop_accessibility_value_invalid".into());
    }
    let _input = target::lock_input()?;
    let lease = admit(execution, true)?;
    if operation == Operation::Focus && super::desktop_control::isolated() {
        return Err("desktop_control_isolated_focus_not_supported".into());
    }
    let observation = OBSERVATIONS
        .get_or_init(Mutex::default)
        .lock()
        .map_err(|_| "desktop_accessibility_busy")?
        .get(observation_id)
        .cloned()
        .ok_or("desktop_accessibility_observation_missing_or_consumed")?;
    if observation.execution != *execution
        || observation.created.elapsed() >= VALID_FOR
        || observation.revision != super::desktop_control::config()?.revision
    {
        return Err("desktop_accessibility_observation_expired_or_changed".into());
    }
    let expected = reference
        .strip_prefix('e')
        .and_then(|index| index.parse::<usize>().ok())
        .and_then(|index| observation.nodes.get(index.checked_sub(1)?))
        .ok_or("desktop_accessibility_node_not_observed")?;
    let verify = || -> Result<WindowTarget, String> {
        let current = target::read_semantic_target(Some(observation.target.window_id))?;
        // Controls are addressed by identity, so a moved window stays valid; a new process does not.
        if current.process_id != observation.target.process_id
            || current.process_started != observation.target.process_started
        {
            return Err("desktop_control_target_changed".into());
        }
        super::desktop_control::check_target(&current)?;
        Ok(current)
    };
    let window = verify()?;
    let client = Client::new()?;
    let element = client.find(window.window_id, expected, &lease)?;
    let (_, node) = client
        .describe(&element)
        .ok_or("desktop_accessibility_target_changed")?;
    if node.disabled {
        return Err("desktop_accessibility_target_disabled".into());
    }
    let [x, y, width, height] = node.bounds;
    let center = (x + width / 2, y + height / 2);
    let inside = center.0 >= window.x
        && center.1 >= window.y
        && i64::from(center.0) < i64::from(window.x) + i64::from(window.width)
        && i64::from(center.1) < i64::from(window.y) + i64::from(window.height);
    super::desktop_control::activity(&window, inside.then_some(center), Some(execution))?;
    verify()?;
    lease.check()?;
    perform(&element, operation, value)?;
    std::thread::sleep(Duration::from_millis(150));
    // Report what the control says now, not what was requested.
    let after = unsafe { element.BuildUpdatedCache(&client.cache) }
        .ok()
        .and_then(|element| client.describe(&element))
        .map(|(_, mut node)| {
            node.reference = reference.to_owned();
            node
        });
    Ok(json!({
        "delivered": true,
        "element": after,
        "windowOpen": target::read_semantic_target(Some(window.window_id)).is_ok(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn node(role: &'static str, name: &str, actions: Vec<&'static str>) -> Node {
        Node {
            reference: "e1".into(),
            role,
            name: name.into(),
            value: None,
            state: None,
            actions,
            disabled: false,
            focused: false,
            password: false,
            offscreen: false,
            bounds: [0, 0, 10, 10],
        }
    }
    #[test]
    fn layout_noise_is_dropped_and_operable_controls_stay() {
        assert!(relevant(&node("button", "", vec!["invoke"])));
        assert!(relevant(&node("text", "Status", vec![])));
        assert!(!relevant(&node("pane", "Container", vec!["focus"])));
        assert!(!relevant(&node("group", "", vec!["focus"])));
        assert!(!relevant(&node("scrollbar", "Vertikal", vec!["set_text"])));
    }
    #[test]
    fn every_query_word_must_match_role_name_or_value() {
        let save = node("button", "Speichern unter", vec!["invoke"]);
        let words = |text: &str| text.split(' ').map(str::to_owned).collect::<Vec<_>>();
        assert!(matches_query(&save, &words("button speichern")));
        assert!(!matches_query(&save, &words("button öffnen")));
        assert!(matches_query(&save, &[]));
    }
    #[test]
    fn long_text_is_marked_as_clipped() {
        assert_eq!(clip("äöü".into(), 3), "äöü");
        assert_eq!(clip("äöüß".into(), 3), "äöü…");
    }
}

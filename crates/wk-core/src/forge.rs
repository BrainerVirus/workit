//! Pure forge readiness, blocker priority, babysit routing, check rollup, and
//! deterministic poll backoff rules (#1254 slice 16).
//!
//! Mirrors `packages/workit-core/src/forge/readiness.ts` and
//! `packages/workit-core/src/forge/report.ts` without I/O.

pub const NO_CHECKS_GRACE_MS: u64 = 120_000;
pub const PUSH_LAG_MS: u64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForgeKind {
    Github,
    Gitlab,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrState {
    Open,
    Closed,
    Merged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mergeable {
    Yes,
    No,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckState {
    Passing,
    Failing,
    Pending,
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChecksRollupState {
    Failing,
    Pending,
    Passing,
    None,
}

impl ChecksRollupState {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Failing => "failing",
            Self::Pending => "pending",
            Self::Passing => "passing",
            Self::None => "none",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnreportedPolicy {
    Wait,
    Allow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReportedChecks {
    pub failing: bool,
    pub pending: bool,
    pub passing: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReadinessInput<'a> {
    pub reported: ReportedChecks,
    pub missing_required: bool,
    pub ci: Option<bool>,
    pub head_polled: Option<&'a str>,
    pub head_now: Option<&'a str>,
    pub grace: bool,
    pub unreported_policy: UnreportedPolicy,
    pub forge_settling: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Readiness {
    Ready {
        head: Option<String>,
        reason: &'static str,
    },
    Failed {
        reason: &'static str,
    },
    Waiting {
        reason: &'static str,
    },
}

impl Readiness {
    #[must_use]
    pub const fn state_str(&self) -> &'static str {
        match self {
            Self::Ready { .. } => "ready",
            Self::Failed { .. } => "failed",
            Self::Waiting { .. } => "waiting",
        }
    }

    #[must_use]
    pub const fn reason(&self) -> &'static str {
        match self {
            Self::Ready { reason, .. } | Self::Failed { reason } | Self::Waiting { reason } => {
                reason
            }
        }
    }
}

#[must_use]
pub fn readiness(input: &ReadinessInput<'_>) -> Readiness {
    let verdict = ci_readiness(input);
    if matches!(verdict, Readiness::Ready { .. }) && input.forge_settling {
        Readiness::Waiting {
            reason: "forge_settling",
        }
    } else {
        verdict
    }
}

fn ci_readiness(input: &ReadinessInput<'_>) -> Readiness {
    if let (Some(polled), Some(now)) = (input.head_polled, input.head_now)
        && !now.starts_with(polled)
    {
        return Readiness::Waiting {
            reason: "head_mismatch",
        };
    }
    let head = input.head_now.or(input.head_polled).map(str::to_owned);
    if input.reported.failing {
        return Readiness::Failed {
            reason: "checks_failing",
        };
    }
    if input.reported.pending {
        return Readiness::Waiting {
            reason: "checks_pending",
        };
    }
    if input.reported.passing && !input.missing_required {
        return Readiness::Ready {
            head,
            reason: "passing",
        };
    }
    let empty = !input.reported.passing && !input.missing_required;
    if !input.grace && empty && input.ci == Some(false) {
        return Readiness::Ready {
            head,
            reason: "no_ci",
        };
    }
    if !input.grace && input.ci != Some(false) && input.unreported_policy == UnreportedPolicy::Allow
    {
        return Readiness::Ready {
            head,
            reason: "unreported_override",
        };
    }
    if !empty {
        return Readiness::Waiting {
            reason: "checks_pending",
        };
    }
    Readiness::Waiting {
        reason: if input.grace {
            "no_checks_yet"
        } else {
            "checks_not_registered"
        },
    }
}

#[must_use]
pub fn checks_state(
    states: &[CheckState],
    missing_required_count: usize,
    head_passed: bool,
) -> ChecksRollupState {
    if states.contains(&CheckState::Failing) {
        return ChecksRollupState::Failing;
    }
    if states.contains(&CheckState::Pending) || missing_required_count > 0 {
        return ChecksRollupState::Pending;
    }
    if !head_passed && !states.is_empty() && states.iter().all(|&s| s == CheckState::Skipped) {
        return ChecksRollupState::Pending;
    }
    if states.is_empty() {
        ChecksRollupState::None
    } else {
        ChecksRollupState::Passing
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NextAction {
    Merged,
    Closed,
    ResolveConflicts,
    Rebase,
    ResolveThreads,
    FixCi,
    WaitingCi,
    AddressReview,
    Review,
    MarkReady,
    InMergeQueue,
    NotMergeable,
    Ready,
}

impl NextAction {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Merged => "MERGED",
            Self::Closed => "CLOSED",
            Self::ResolveConflicts => "RESOLVE_CONFLICTS",
            Self::Rebase => "REBASE",
            Self::ResolveThreads => "RESOLVE_THREADS",
            Self::FixCi => "FIX_CI",
            Self::WaitingCi => "WAITING_CI",
            Self::AddressReview => "ADDRESS_REVIEW",
            Self::Review => "REVIEW",
            Self::MarkReady => "MARK_READY",
            Self::InMergeQueue => "IN_MERGE_QUEUE",
            Self::NotMergeable => "NOT_MERGEABLE",
            Self::Ready => "READY",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BabysitAction {
    Wait,
    WaitForge,
    MarkReady,
    FixCi,
    AddressThreads,
    UpdateBranch,
    Ready,
    Merged,
}

impl BabysitAction {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Wait => "wait",
            Self::WaitForge => "wait-forge",
            Self::MarkReady => "mark-ready",
            Self::FixCi => "fix-ci",
            Self::AddressThreads => "address-threads",
            Self::UpdateBranch => "update-branch",
            Self::Ready => "ready",
            Self::Merged => "merged",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Blocker {
    pub next: NextAction,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct NextInput<'a> {
    pub forge: ForgeKind,
    pub state: PrState,
    pub draft: bool,
    pub conflicts: bool,
    pub rebase_required: bool,
    pub mergeable: Mergeable,
    pub merge_state: Option<&'a str>,
    pub in_merge_queue: bool,
    pub review_decision: Option<&'a str>,
    pub threads: usize,
    pub ci: Readiness,
    pub checks_required: bool,
}

#[must_use]
pub fn blockers_of(input: &NextInput<'_>) -> Vec<Blocker> {
    if input.state == PrState::Merged {
        return vec![Blocker {
            next: NextAction::Merged,
            reason: "merged".into(),
        }];
    }
    if input.state == PrState::Closed {
        return vec![Blocker {
            next: NextAction::Closed,
            reason: "closed".into(),
        }];
    }
    let mut out: Vec<Blocker> = Vec::new();
    let ms = input.merge_state.unwrap_or("");
    if input.conflicts {
        out.push(Blocker {
            next: NextAction::ResolveConflicts,
            reason: "conflicts".into(),
        });
    }
    if input.rebase_required {
        out.push(Blocker {
            next: NextAction::Rebase,
            reason: "behind_base_required".into(),
        });
    }
    if input.threads > 0 || ms == "discussions_not_resolved" {
        out.push(Blocker {
            next: NextAction::ResolveThreads,
            reason: "unresolved_threads".into(),
        });
    }
    match &input.ci {
        Readiness::Failed { .. } => out.push(Blocker {
            next: NextAction::FixCi,
            reason: if input.checks_required {
                "required_checks_failing".into()
            } else {
                "checks_failing".into()
            },
        }),
        Readiness::Waiting { reason } => out.push(Blocker {
            next: NextAction::WaitingCi,
            reason: (*reason).to_owned(),
        }),
        Readiness::Ready { .. } => {}
    }
    if input.review_decision == Some("changes_requested") || ms == "requested_changes" {
        out.push(Blocker {
            next: NextAction::AddressReview,
            reason: "changes_requested".into(),
        });
    } else if input.review_decision == Some("review_required") || ms == "not_approved" {
        out.push(Blocker {
            next: NextAction::Review,
            reason: "review_required".into(),
        });
    }
    if input.draft || ms == "draft" || ms == "draft_status" {
        out.push(Blocker {
            next: NextAction::MarkReady,
            reason: "draft".into(),
        });
    }
    if input.in_merge_queue {
        out.push(Blocker {
            next: NextAction::InMergeQueue,
            reason: "in_merge_queue".into(),
        });
    }
    if out.is_empty() {
        let allowed = match input.forge {
            ForgeKind::Github => matches!(ms, "clean" | "unstable" | "has_hooks"),
            ForgeKind::Gitlab => ms == "mergeable",
        };
        if input.mergeable == Mergeable::Unknown {
            out.push(Blocker {
                next: NextAction::NotMergeable,
                reason: "mergeability_unknown".into(),
            });
        } else if !allowed {
            let suffix = if ms.is_empty() { "unknown" } else { ms };
            out.push(Blocker {
                next: NextAction::NotMergeable,
                reason: format!("merge_state_{suffix}"),
            });
        }
    }
    out
}

#[must_use]
pub fn next_action(input: &NextInput<'_>) -> NextAction {
    blockers_of(input)
        .first()
        .map_or(NextAction::Ready, |b| b.next)
}

#[must_use]
pub fn babysit_action(
    next: NextAction,
    reason: Option<&str>,
    draft: bool,
) -> Option<BabysitAction> {
    match next {
        NextAction::Merged => Some(BabysitAction::Merged),
        NextAction::Closed => None,
        NextAction::ResolveConflicts | NextAction::Rebase => Some(BabysitAction::UpdateBranch),
        NextAction::ResolveThreads | NextAction::AddressReview => {
            Some(BabysitAction::AddressThreads)
        }
        NextAction::FixCi => Some(BabysitAction::FixCi),
        NextAction::WaitingCi => Some(BabysitAction::Wait),
        NextAction::InMergeQueue => Some(BabysitAction::WaitForge),
        _ => {
            if draft {
                Some(BabysitAction::MarkReady)
            } else if next == NextAction::NotMergeable && reason == Some("mergeability_unknown") {
                Some(BabysitAction::WaitForge)
            } else {
                Some(BabysitAction::Ready)
            }
        }
    }
}

#[must_use]
pub fn poll_delay(interval_ms: u64, poll: u32) -> u64 {
    let cap = interval_ms.max(120_000);
    let factor = 1.5_f64.powi(i32::try_from(poll).unwrap_or(30));
    let scaled = (interval_ms as f64 * factor).round();
    if !scaled.is_finite() || scaled >= cap as f64 {
        cap
    } else {
        (scaled.max(0.0) as u64).min(cap)
    }
}

/// Parses a human duration (`30`, `30s`, `500ms`, `20m`, `1h`) into milliseconds.
pub fn parse_duration_ms(raw: &str) -> Result<u64, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("empty duration".into());
    }
    let (num_str, mult) = if let Some(v) = s.strip_suffix("ms") {
        (v, 1.0_f64)
    } else if let Some(v) = s.strip_suffix('s') {
        (v, 1_000.0_f64)
    } else if let Some(v) = s.strip_suffix('m') {
        (v, 60_000.0_f64)
    } else if let Some(v) = s.strip_suffix('h') {
        (v, 3_600_000.0_f64)
    } else {
        (s, 1_000.0_f64)
    };
    let parsed: f64 = num_str
        .trim()
        .parse()
        .map_err(|_| format!("invalid duration: {raw}"))?;
    if !parsed.is_finite() || parsed < 0.0 {
        return Err(format!("invalid duration: {raw}"));
    }
    let ms = (parsed * mult).round();
    if !ms.is_finite() || ms > u64::MAX as f64 {
        return Err(format!("duration out of range: {raw}"));
    }
    Ok(ms as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_covers_all_core_transitions() {
        let base = ReadinessInput {
            reported: ReportedChecks {
                failing: false,
                pending: false,
                passing: true,
            },
            missing_required: false,
            ci: Some(true),
            head_polled: Some("abc123"),
            head_now: Some("abc123456"),
            grace: false,
            unreported_policy: UnreportedPolicy::Wait,
            forge_settling: false,
        };
        assert_eq!(
            readiness(&base),
            Readiness::Ready {
                head: Some("abc123456".into()),
                reason: "passing"
            }
        );

        let mut settling = base.clone();
        settling.forge_settling = true;
        assert_eq!(
            readiness(&settling),
            Readiness::Waiting {
                reason: "forge_settling"
            }
        );

        let mut mismatch = base.clone();
        mismatch.head_now = Some("def999");
        assert_eq!(
            readiness(&mismatch),
            Readiness::Waiting {
                reason: "head_mismatch"
            }
        );

        let mut fail_fast = base.clone();
        fail_fast.reported.failing = true;
        fail_fast.reported.pending = true;
        assert_eq!(
            readiness(&fail_fast),
            Readiness::Failed {
                reason: "checks_failing"
            }
        );

        let empty_no_ci = ReadinessInput {
            reported: ReportedChecks {
                failing: false,
                pending: false,
                passing: false,
            },
            missing_required: false,
            ci: Some(false),
            head_polled: None,
            head_now: Some("abc"),
            grace: false,
            unreported_policy: UnreportedPolicy::Wait,
            forge_settling: false,
        };
        assert_eq!(
            readiness(&empty_no_ci),
            Readiness::Ready {
                head: Some("abc".into()),
                reason: "no_ci"
            }
        );

        let mut empty_grace = empty_no_ci.clone();
        empty_grace.grace = true;
        assert_eq!(
            readiness(&empty_grace),
            Readiness::Waiting {
                reason: "no_checks_yet"
            }
        );
    }

    #[test]
    fn poll_delay_and_duration_parsing_match_ts() {
        assert_eq!(poll_delay(30_000, 0), 30_000);
        assert_eq!(poll_delay(30_000, 1), 45_000);
        assert_eq!(poll_delay(30_000, 2), 67_500);
        assert_eq!(poll_delay(30_000, 3), 101_250);
        assert_eq!(poll_delay(30_000, 4), 120_000);
        assert_eq!(parse_duration_ms("500ms"), Ok(500));
        assert_eq!(parse_duration_ms("30s"), Ok(30_000));
        assert_eq!(parse_duration_ms("20m"), Ok(1_200_000));
        assert_eq!(parse_duration_ms("1h"), Ok(3_600_000));
        assert_eq!(parse_duration_ms("15"), Ok(15_000));
        assert!(parse_duration_ms("-5s").is_err());
    }
}

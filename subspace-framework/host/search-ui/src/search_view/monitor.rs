use std::{collections::BTreeSet, time::Duration};

use gpui_kit::{AppContext as _, Context, Window};

use super::SearchView;
use crate::full_text::{RerankerStatus, SourceStatus, Target};

const SOURCE_REFRESH_INTERVAL: Duration = Duration::from_secs(3);

struct Observation {
    sources: Vec<SourceStatus>,
    valid: bool,
    stamp: u64,
    model: Option<RerankerStatus>,
}

impl SearchView {
    pub(super) fn monitor_sources(&self, window: &mut Window, cx: &mut Context<Self>) {
        let service = self.service.clone();
        cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor()
                    .timer(SOURCE_REFRESH_INTERVAL)
                    .await;
                let Ok((generation, source_generation, targets)) = this
                    .update_in(cx, |this, _, _| {
                        (this.generation, this.source_generation, this.scope_probes())
                    })
                else {
                    break;
                };
                let service = service.clone();
                let result = cx
                    .background_spawn(async move {
                        let sources = service.sources()?;
                        // SourceStatus exposes account, not tenant/endpoint. Reading one target
                        // per visible board detects those scope changes without indexing work.
                        let valid = targets
                            .iter()
                            .all(|target| matches!(service.read(target), Ok(Some(_))));
                        Ok::<_, String>(Observation {
                            sources,
                            valid,
                            stamp: service.change_stamp(),
                            model: service.reranker_status(),
                        })
                    })
                    .await;
                if this
                    .update_in(cx, |this, window, cx| {
                        if generation != this.generation
                            || source_generation != this.source_generation
                        {
                            return;
                        }
                        this.accept_source_check(result, window, cx);
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
    }

    fn scope_probes(&self) -> Vec<Target> {
        let mut seen = BTreeSet::new();
        self.response
            .iter()
            .flat_map(|response| &response.hits)
            .filter(|hit| seen.insert(hit.target.scope.board.clone()))
            .map(|hit| hit.target.clone())
            .collect()
    }

    fn accept_source_check(
        &mut self,
        result: Result<Observation, String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match result {
            Ok(observation) => self.accept_observation(observation, window, cx),
            Err(error) if self.response.is_some() || self.loading => {
                self.invalidate(cx);
                self.error = Some(error);
            }
            Err(_) => {}
        }
    }
    fn accept_observation(
        &mut self,
        observation: Observation,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.observe_model(observation.model, cx);
        let sources = observation.sources;
        if identities(&sources) != identities(&self.sources) {
            self.sources_changed(&sources, window, cx);
        } else if !observation.valid {
            self.refresh_invalid_results(window, cx);
        } else if self
            .result_stamp
            .is_some_and(|stamp| stamp != observation.stamp)
        {
            self.refresh_results(window, cx);
        }
        if self.managing && usage(&sources) != usage(&self.sources) {
            cx.notify();
        }
        self.sources = sources;
    }

    fn sources_changed(
        &mut self,
        sources: &[SourceStatus],
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let first_binding = binds_new_accounts(&self.sources, sources);
        let submitted = self.response.is_some() || self.loading;
        self.refresh_sources(window, cx);
        if first_binding && submitted && !self.managing && !self.busy {
            self.submit(window, cx);
        } else {
            self.notice = Some(
                "Search sources changed. Search again to use the current account and settings."
                    .into(),
            );
        }
    }

    fn refresh_invalid_results(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.managing || self.busy {
            self.invalidate(cx);
        } else {
            self.submit(window, cx);
        }
    }

    fn observe_model(&mut self, model: Option<RerankerStatus>, cx: &mut Context<Self>) {
        let installed =
            |model: &Option<RerankerStatus>| model.as_ref().map(|status| status.installed);
        if !self.installing && installed(&self.model) != installed(&model) {
            self.model = model;
            cx.notify();
        }
    }
}

fn identities(sources: &[SourceStatus]) -> BTreeSet<(&str, bool, Option<&str>)> {
    sources
        .iter()
        .map(|source| {
            (
                source.board.as_str(),
                source.enabled,
                source.account.as_deref(),
            )
        })
        .collect()
}

/// First-time bindings can fill a previously empty source. Account
/// changes and policy changes still retire the submitted query.
fn binds_new_accounts(previous: &[SourceStatus], current: &[SourceStatus]) -> bool {
    previous.len() == current.len()
        && previous.iter().all(|old| {
            current.iter().any(|new| {
                old.board == new.board
                    && old.enabled == new.enabled
                    && (old.account.is_none() || old.account == new.account)
            })
        })
}

fn usage(sources: &[SourceStatus]) -> BTreeSet<(&str, u64, u64, &str)> {
    sources
        .iter()
        .map(|source| {
            (
                source.board.as_str(),
                source.records,
                source.bytes,
                source.message.as_str(),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::identities;
    use crate::full_text::SourceStatus;

    #[test]
    fn ordinary_cache_growth_does_not_invalidate_scope_but_account_and_policy_do() {
        let mut source = SourceStatus {
            board: "irc".into(),
            enabled: true,
            account: Some("a".into()),
            records: 1,
            bytes: 100,
            message: "Partial history".into(),
        };
        let original = [source.clone()];
        source.records = 2;
        source.bytes = 200;
        assert_eq!(identities(&original), identities(&[source.clone()]));
        source.account = Some("b".into());
        assert_ne!(identities(&original), identities(&[source.clone()]));
        source.account = Some("a".into());
        source.enabled = false;
        assert_ne!(identities(&original), identities(&[source]));
    }
}

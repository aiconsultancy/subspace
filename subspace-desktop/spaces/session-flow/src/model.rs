//! Core enums, filter windows, and age formatting for Session Flow.

const MINUTES_PER_HOUR: u32 = 60;
const SIX_HOURS_MINUTES: u32 = 360;
const MINUTES_PER_DAY: u32 = 1_440;
const SEVEN_DAYS_MINUTES: u32 = 10_080;

/// The role an agent plays in a fleet conversation tree.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum AgentRole {
    RearAdmiral,
    Captain,
    Crew,
    Subagent,
    Subsession,
}

impl AgentRole {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::RearAdmiral => "REAR ADMIRAL",
            Self::Captain => "CAPTAIN",
            Self::Crew => "CREW",
            Self::Subagent => "SUB-AGENT",
            Self::Subsession => "SUB-SESSION",
        }
    }

    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::RearAdmiral => "Rear Admiral",
            Self::Captain => "Captain",
            Self::Crew => "Crew",
            Self::Subagent => "Sub-agent",
            Self::Subsession => "Sub-session",
        }
    }

    pub(crate) fn node_type(self) -> &'static str {
        match self {
            Self::RearAdmiral => "rear-admiral",
            Self::Captain => "captain",
            Self::Crew => "crew",
            Self::Subagent => "subagent",
            Self::Subsession => "subsession",
        }
    }

    pub(crate) fn is_mini(self) -> bool {
        match self {
            Self::Subagent | Self::Subsession => true,
            Self::RearAdmiral | Self::Captain | Self::Crew => false,
        }
    }
}

/// Execution state of an agent session or conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionStatus {
    Streaming,
    Active,
    Queued,
    Completed,
    Idle,
    Failed,
}

impl SessionStatus {
    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Streaming => "Streaming",
            Self::Active => "Active",
            Self::Queued => "Queued",
            Self::Completed => "Completed",
            Self::Idle => "Idle",
            Self::Failed => "Failed",
        }
    }

    pub(crate) fn is_live(self) -> bool {
        match self {
            Self::Streaming | Self::Active => true,
            Self::Queued | Self::Completed | Self::Idle | Self::Failed => false,
        }
    }
}

/// Conversation age window filter.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum AgeFilter {
    OneHour,
    SixHours,
    #[default]
    TwentyFourHours,
    SevenDays,
    All,
}

impl AgeFilter {
    pub(crate) const ALL: [Self; 5] = [
        Self::OneHour,
        Self::SixHours,
        Self::TwentyFourHours,
        Self::SevenDays,
        Self::All,
    ];

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::OneHour => "1h",
            Self::SixHours => "6h",
            Self::TwentyFourHours => "24h",
            Self::SevenDays => "7d",
            Self::All => "All",
        }
    }

    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::OneHour => "Last hour",
            Self::SixHours => "Last 6 hours",
            Self::TwentyFourHours => "Last 24 hours",
            Self::SevenDays => "Last 7 days",
            Self::All => "All history",
        }
    }

    pub(crate) fn includes_age(self, age_minutes: u32) -> bool {
        match self {
            Self::OneHour => age_minutes <= MINUTES_PER_HOUR,
            Self::SixHours => age_minutes <= SIX_HOURS_MINUTES,
            Self::TwentyFourHours => age_minutes <= MINUTES_PER_DAY,
            Self::SevenDays => age_minutes <= SEVEN_DAYS_MINUTES,
            Self::All => true,
        }
    }
}

/// Progressive detail level for rendering a session transcript.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum TranscriptDetail {
    /// Prompts, replies, and a single per-turn tool/edit rollup — no code or thinking.
    Summary,
    /// Summarised single-line tool calls and edited file counts — no code, diffs, or thinking.
    Compact,
    /// Full tool inputs/outputs and inline file diffs — hides thinking blocks.
    Detailed,
    /// Full transcript: all thinking, tool call payloads, and inline file diffs.
    #[default]
    Everything,
}

impl TranscriptDetail {
    pub(crate) const ALL: [Self; 4] = [
        Self::Summary,
        Self::Compact,
        Self::Detailed,
        Self::Everything,
    ];

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Summary => "Summary",
            Self::Compact => "Compact",
            Self::Detailed => "Detailed",
            Self::Everything => "Everything",
        }
    }

    pub(crate) fn tooltip(self) -> &'static str {
        match self {
            Self::Summary => {
                "Conversation only with a turn rollup (no code, tools, or thinking · 1)"
            }
            Self::Compact => "Summarised tool calls and edited files without code or thinking (2)",
            Self::Detailed => "Full tool call payloads and inline file diffs without thinking (3)",
            Self::Everything => "All thinking, full tool call inputs/outputs, and file diffs (4)",
        }
    }

    pub(crate) fn from_slug(slug: &str) -> Option<Self> {
        match slug {
            "summary" => Some(Self::Summary),
            "compact" => Some(Self::Compact),
            "detailed" => Some(Self::Detailed),
            "everything" | "full" => Some(Self::Everything),
            _ => None,
        }
    }

    pub(crate) fn shows_thinking(self) -> bool {
        match self {
            Self::Everything => true,
            Self::Summary | Self::Compact | Self::Detailed => false,
        }
    }

    pub(crate) fn shows_tool_rows(self) -> bool {
        match self {
            Self::Summary => false,
            Self::Compact | Self::Detailed | Self::Everything => true,
        }
    }
}

/// Whether a long-running session's transcript shows only the followed thread
/// or all turns across the full session.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum TranscriptScope {
    #[default]
    FullSession,
    ThreadOnly,
}

impl TranscriptScope {
    pub(crate) fn toggle(self) -> Self {
        match self {
            Self::FullSession => Self::ThreadOnly,
            Self::ThreadOnly => Self::FullSession,
        }
    }
}

/// Whether demo live streaming is currently running.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum StreamState {
    #[default]
    Live,
    Paused,
}

impl StreamState {
    pub(crate) fn toggle(self) -> Self {
        match self {
            Self::Live => Self::Paused,
            Self::Paused => Self::Live,
        }
    }
}

/// Direction when walking conversation graph hops.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WalkDirection {
    Previous,
    Next,
}

/// Where the displayed fleet dataset came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum FleetSource {
    Demo,
    LiveFleet { fleet_id: String },
}

/// Scope shown in the primary graph tab.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) enum GraphScope {
    #[default]
    AllSessions,
    Thread(String),
}

impl GraphScope {
    pub(crate) fn thread_id(&self) -> Option<&str> {
        match self {
            Self::AllSessions => None,
            Self::Thread(id) => Some(id.as_str()),
        }
    }
}

/// Active tab inside the workspace pane.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum ActiveTab {
    #[default]
    Graph,
    Subagents,
    Transcript,
}

/// Format an age in minutes for compact UI display.
pub(crate) fn format_age(minutes: u32) -> String {
    if minutes < MINUTES_PER_HOUR {
        format!("{minutes}m ago")
    } else if minutes < MINUTES_PER_DAY {
        format!("{}h ago", minutes / MINUTES_PER_HOUR)
    } else {
        format!("{}d ago", minutes / MINUTES_PER_DAY)
    }
}

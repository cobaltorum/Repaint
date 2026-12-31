//! Who can do what, which the recorded answers don't cover.

use repaint_config::dashboard::{Access, Dashboard, Member};
use repaint_config::reports::{MessageReports, ReportBlock};
use repaint_config::{Settings, initial, resolve_id};
use serde_json::json;

const USER: &str = "300000000000000002";
const ROLE: &str = "300000000000000003";

fn member(roles: &[String], permissions: u64) -> Member<'_> {
    Member {
        user_id: USER,
        is_owner: false,
        roles,
        permissions,
    }
}

#[test]
fn opens_the_dashboard_to_the_right_people() {
    let roles = [ROLE.to_owned()];
    let access = |settings, moderation, grants| Access {
        settings,
        moderation,
        grants,
    };
    let dashboard: Dashboard = initial();
    let owner = Member {
        is_owner: true,
        ..member(&[], 0)
    };

    assert_eq!(dashboard.access(owner), access(true, true, true));
    assert_eq!(dashboard.access(member(&[], 8)), access(true, true, true));
    assert_eq!(dashboard.access(member(&[], 32)), access(true, true, false));
    assert_eq!(
        dashboard.access(member(&roles, 4)),
        access(false, false, false)
    );

    for (field, expected) in [
        ("users", access(true, true, false)),
        ("roles", access(true, true, false)),
        ("moderation_users", access(false, true, false)),
        ("moderation_roles", access(false, true, false)),
    ] {
        let id = if field.ends_with("users") { USER } else { ROLE };
        let dashboard = Dashboard::read(json!({ field: [id] })).expect("the grant is valid");
        assert_eq!(dashboard.access(member(&roles, 0)), expected, "{field}");
    }
}

#[test]
fn lets_the_right_people_manage_evidence() {
    let roles = [ROLE.to_owned()];
    assert!(member(&[], 8).can_manage_evidence(&[]));
    assert!(member(&[], 32).can_manage_evidence(&[]));
    assert!(member(&roles, 0).can_manage_evidence(&roles));
    assert!(!member(&[], 4).can_manage_evidence(&roles));
}

#[test]
fn keeps_the_longest_report_block() {
    let block = |user_id: &str, until| ReportBlock {
        user_id: user_id.to_owned(),
        until,
    };
    let mut reports: MessageReports = initial();
    reports.blacklisted_users = vec![
        block(USER, Some(1)),
        block(USER, Some(20)),
        block(USER, Some(10)),
        block(ROLE, Some(1)),
    ];

    assert_eq!(reports.block_of(USER, 5_000), Some(&block(USER, Some(20))));
    assert_eq!(reports.block_of(USER, 20_000), None);

    reports.set_block(USER, Some(block(USER, None)), 5_000);
    assert_eq!(reports.blacklisted_users, [block(USER, None)]);
    reports.set_block(USER, None, 5_000);
    assert!(reports.blacklisted_users.is_empty());
}

#[test]
fn finds_the_id_a_setting_stands_for() {
    let variables = json!({ "message_id": USER, "name": "Ada" });
    let variables = variables.as_object().expect("it's an object");
    assert_eq!(resolve_id(ROLE, variables), Some(ROLE));
    assert_eq!(resolve_id("${message_id}", variables), Some(USER));
    assert_eq!(resolve_id("${name}", variables), None);
    assert_eq!(resolve_id("${other}", variables), None);
}

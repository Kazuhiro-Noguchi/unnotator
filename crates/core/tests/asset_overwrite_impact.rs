//! 上書きの影響の集計（読み取りだけ）。アセットの追加で同じパスに別の内容を上書きするとき、警告に出す件数。

#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use support::{new_project, read_conn, seeded_project, snapshot};
use unnotator_core::assets::AssetImpact;

fn paths(list: &[&str]) -> Vec<String> {
    list.iter().map(|p| (*p).to_owned()).collect()
}

#[test]
fn counts_annotations_relations_and_groups_per_asset() {
    let (_dir, store, seed) = seeded_project();
    let impact = store
        .overwrite_impact(&paths(&["a1.bin", "a2.bin"]))
        .unwrap();
    assert_eq!(
        impact,
        vec![
            AssetImpact {
                asset_id: seed.assets[0].clone(),
                rel_path: "a1.bin".into(),
                annotations: 2,
                relations: 1,
                groups: 1,
            },
            AssetImpact {
                asset_id: seed.assets[1].clone(),
                rel_path: "a2.bin".into(),
                annotations: 1,
                relations: 1,
                groups: 1,
            },
        ]
    );
}

#[test]
fn a_relation_or_group_spanning_two_assets_counts_once_per_asset_not_twice() {
    let (_dir, store, _seed) = seeded_project();
    let impact = store.overwrite_impact(&paths(&["a1.bin"])).unwrap();
    assert_eq!(impact.len(), 1);
    assert_eq!((impact[0].relations, impact[0].groups), (1, 1));
}

#[test]
fn unknown_paths_are_left_out_and_the_order_follows_the_request() {
    let (_dir, store, _seed) = seeded_project();
    let impact = store
        .overwrite_impact(&paths(&["nope.bin", "a2.bin", "a1.bin", "a2.bin"]))
        .unwrap();
    let names: Vec<_> = impact.iter().map(|i| i.rel_path.as_str()).collect();
    assert_eq!(names, ["a2.bin", "a1.bin"]);
}

#[test]
fn an_asset_without_records_reports_zeros() {
    let (_dir, store) = new_project(&["x"]);
    let impact = store.overwrite_impact(&paths(&["x.bin"])).unwrap();
    assert_eq!(impact.len(), 1);
    assert_eq!(
        (impact[0].annotations, impact[0].relations, impact[0].groups),
        (0, 0, 0)
    );
}

#[test]
fn it_only_reads() {
    let (dir, store, _seed) = seeded_project();
    let before = snapshot(&read_conn(dir.path()));
    store.overwrite_impact(&paths(&["a1.bin"])).unwrap();
    assert_eq!(snapshot(&read_conn(dir.path())), before);
}

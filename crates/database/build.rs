//! Lists the migrations, so the program has them with it.

use std::{env, fmt::Write, fs, path::Path};

fn main() {
    let folder =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/database/prisma/migrations");
    println!("cargo::rerun-if-changed={}", folder.display());

    let mut names: Vec<String> = fs::read_dir(&folder)
        .expect("the migrations are there")
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| folder.join(name).join("migration.sql").is_file())
        .collect();

    // Their names start with when they were made.
    names.sort();

    let mut list = "[\n".to_owned();
    for name in names {
        let path = folder.join(&name).join("migration.sql");
        writeln!(list, "    ({name:?}, include_str!({path:?})),").expect("text can be written to");
    }

    list.push(']');

    let output = Path::new(&env::var("OUT_DIR").expect("Cargo sets it")).join("migrations.rs");
    fs::write(output, list).expect("the list can be written");
}

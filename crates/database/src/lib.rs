//! The main database: its tables, connections, and migrations.
//!
//! Prisma owns the schema, in `packages/database`. The tables here are generated from it.

mod connect;
mod enumeration;
mod ids;
mod listen;
mod migrate;
#[rustfmt::skip]
pub mod tables;
#[cfg(test)]
mod tests;

pub use connect::{Connection, Database, Error};
pub use ids::{CountedTable, next_id, next_ids, parse_record_id};
pub use listen::{Notice, listen};
pub use migrate::migrate;

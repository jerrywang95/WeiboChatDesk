//! Native desktop data model. The transitional Python adapter is opt-in.
pub mod archive;
pub mod attitude;
#[cfg(feature = "bridge")]
mod bridge;
pub mod comet;
pub mod directory;
pub mod groups;
pub mod history;
pub mod message;
pub mod outbox;
pub mod read;
pub mod search;
pub mod service;
pub mod socket;
pub mod sync;
pub mod text;
pub mod upload;
pub mod upstream;

mod resolve;

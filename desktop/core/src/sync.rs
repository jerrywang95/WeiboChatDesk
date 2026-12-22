//! Resume a gap in two spans. Re-read the newest page even when resuming an older cursor.
#[derive(Debug)]
pub struct Catchup {
    boundary: Option<u64>,
    resume: Option<u64>,
    previous: Option<u64>,
    up: Option<u64>,
    deep: bool,
    top: Option<u64>,
    dirty_new: bool,
    dirty_old: bool,
}

#[derive(Default, Debug, PartialEq)]
pub struct Step {
    pub joined: bool,
    pub next: Option<u64>,
    pub cursor: Option<u64>,
    pub top: Option<u64>,
    pub up: Option<u64>,
    pub clear_up: bool,
}

impl Catchup {
    pub fn new(
        boundary: Option<u64>,
        resume: Option<u64>,
        previous: Option<u64>,
        up: Option<u64>,
    ) -> Self {
        Self {
            boundary,
            resume,
            previous,
            up,
            deep: resume.is_none() && up.is_none(),
            top: None,
            dirty_new: false,
            dirty_old: false,
        }
    }
    // Only called after all writes in a page have succeeded. A parse failure freezes
    // its own span but does not prevent the other span from making progress.
    pub fn page(&mut self, oldest: u64, newest: Option<u64>, count: usize, dirty: bool) -> Step {
        self.top = self.top.or(newest);
        if self.boundary.is_some_and(|b| oldest <= b) || count == 0 {
            return Step {
                joined: true,
                ..Step::default()
            };
        }
        let mut s = Step::default();
        if !self.deep {
            self.dirty_new |= dirty;
            if self.previous.is_none_or(|p| p == 0 || oldest <= p) || count < 50 {
                self.deep = true;
                s.next = self.resume.or(Some(oldest));
                if self.boundary.is_some() && !self.dirty_new && self.top.is_some() {
                    s.top = self.top;
                    s.clear_up = true;
                }
            } else if let Some(up) = self.up.take() {
                s.next = Some(up);
            } else {
                s.next = Some(oldest);
                if self.boundary.is_some() && !self.dirty_new {
                    s.up = s.next;
                }
            }
        } else if count < 50 {
            s.joined = true;
        } else {
            self.dirty_old |= dirty;
            s.next = Some(oldest);
            if self.boundary.is_some() && !self.dirty_old {
                s.cursor = s.next;
                if !self.dirty_new {
                    s.top = self.top;
                }
            }
        }
        s
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resume_and_freeze() {
        let mut c = Catchup::new(Some(100), Some(400), Some(600), Some(700));
        assert_eq!(c.page(900, Some(949), 50, false).next, Some(700));
        assert_eq!(c.page(650, Some(699), 50, true).up, None);
        let jump = c.page(600, Some(649), 50, false);
        assert_eq!(jump.next, Some(400));
        assert!(!jump.clear_up);
        let deep = c.page(350, Some(399), 50, false);
        assert_eq!(deep.cursor, Some(350));
        assert_eq!(deep.top, None);
        assert_eq!(c.page(300, Some(349), 50, true).cursor, None);
        assert_eq!(c.page(250, Some(299), 50, false).cursor, None);
        assert!(c.page(100, Some(149), 50, false).joined);
    }
}

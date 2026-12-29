//! Resume a gap in two spans. Re-read the newest page even when resuming an older cursor.
/// 连续空页确认次数：单次空页（平台瞬时抽风）不能判「到头」。
const CONFIRM_EMPTY: u32 = 2;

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
    empty: u32,
}

#[derive(Default, Debug, PartialEq)]
pub struct Step {
    pub joined: bool,
    pub next: Option<u64>,
    pub cursor: Option<u64>,
    pub top: Option<u64>,
    pub up: Option<u64>,
    pub clear_up: bool,
    /// 空页但还没凑够确认次数：调用方必须用**同一个游标**再请求一次。
    pub again: bool,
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
            empty: 0,
        }
    }
    // Only called after all writes in a page have succeeded. A parse failure freezes
    // its own span but does not prevent the other span from making progress.
    pub fn page(&mut self, oldest: u64, newest: Option<u64>, count: usize, dirty: bool) -> Step {
        // 空页要先判：边界=0（空库回填）时 oldest 也是 0，不能拿 0<=0 当「已到头」。
        // 单次空页不等于到头：连续两次空页（同一游标重放）才确认边界。
        if count == 0 {
            self.empty += 1;
            if self.empty >= CONFIRM_EMPTY {
                return Step {
                    joined: true,
                    ..Step::default()
                };
            }
            return Step {
                again: true,
                ..Step::default()
            };
        }
        self.empty = 0;
        self.top = self.top.or(newest);
        if self.boundary.is_some_and(|b| oldest <= b) {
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
        } else {
            // 深区短页不再判「到头」：按正常页继续从本页最旧往更早翻；到底由连续空页确认。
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
    #[test]
    fn single_empty_page_does_not_join_and_short_page_continues() {
        // 深区（空库回填）：短页不判到头，继续从本页最旧往下；单次空页只要求同游标重放。
        let mut c = Catchup::new(Some(0), None, None, None);
        let p1 = c.page(900, Some(949), 50, false);
        assert!(!p1.joined);
        assert_eq!(p1.cursor, Some(900));
        let short = c.page(880, Some(899), 20, false); // 短页
        assert!(!short.joined, "短页不能判到头");
        assert_eq!(short.next, Some(880));
        assert_eq!(short.cursor, Some(880));
        // 空页 1：不 joined，要求同游标重放（again）
        let e1 = c.page(0, None, 0, false);
        assert!(!e1.joined);
        assert!(e1.again);
        assert_eq!(e1.next, None);
        // 中间来了一页真数据：重置空页计数
        let mid = c.page(850, Some(879), 50, false);
        assert_eq!(mid.next, Some(850));
        let e2 = c.page(0, None, 0, false);
        assert!(e2.again && !e2.joined, "再次空页只算第 1 次");
        let e3 = c.page(0, None, 0, false);
        assert!(e3.joined, "连续两次空页才确认到头");
    }
    #[test]
    fn short_page_in_increment_still_jumps_to_resume() {
        // 续补的增量段：短页说明增量已覆盖到 prev_top，跳回旧断点（行为保持不变）
        let mut c = Catchup::new(Some(100), Some(400), Some(600), None);
        let s = c.page(620, Some(649), 12, false);
        assert_eq!(s.next, Some(400));
        assert_eq!(s.top, Some(649));
        assert!(s.clear_up && s.cursor.is_none());
    }
}

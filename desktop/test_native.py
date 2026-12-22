"""Run the existing offline regression suites against the native modules."""
import unittest
from tests import _env
from backend import live, store, pipeline, profiles, quoting, readstate, group_settings, config_store
from weibo_im import db, parser
from desktop.test_history import native

if __name__ == "__main__":
    core = native()
    for module in (live, store, pipeline, profiles, quoting, readstate, group_settings, config_store, db, parser):
        module._native = core
    unittest.main(module=None, argv=["native", "tests.test_send_archive", "tests.test_catchup",
        "tests.test_db_triggers", "tests.test_attitude_live", "tests.test_search_plan",
        "tests.test_search_filters", "tests.test_quoting", "tests.test_quote_resolve",
        "tests.test_group_members", "tests.test_group_settings", "tests.test_file_messages",
        "tests.test_recall", "tests.test_live_video_rotate", "tests.test_link_platform",
        "tests.test_media", "tests.test_share_https"])

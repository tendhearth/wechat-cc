use super::validate;

// 2026-12-12 主人定:大脑那台不跑测试;有人在用的那台不许弹窗。两台都开不出 QA 窗口,哪怕是 debug 的 QA 包。
#[test]
fn the_brain_machine_and_the_machine_in_daily_use_never_open_a_qa_window() {
    for (home, computer) in [
        ("/Users/home", "Home’s Mac mini"),
        ("/Users/xgz", "xgz’s Mac Mini"),
        ("/Users/xgz", "Homebot’s Mac mini"),
        ("/Users/homebot", "xgz’s Mac Mini"),
    ] { assert!(validate(true, "com.tendhearth.cc-motion-qa-20261029", home, computer).is_err()); }
}

#[test]
fn secondary_mini_requires_its_exact_identity_pair_and_debug_qa() {
    assert!(validate(true, "com.tendhearth.cc-motion-qa-20261029", "/Users/homebot", "Homebot’s Mac mini").is_ok());
    for (debug, identifier, home, computer) in [
        (false, "com.tendhearth.cc-motion-qa-20261029", "/Users/homebot", "Homebot’s Mac mini"),
        (true, "com.tendhearth.wechat-cc", "/Users/homebot", "Homebot’s Mac mini"),
        (true, "com.tendhearth.cc-motion-qa-20261029", "/Users/home", "Homebot’s Mac mini"),
        (true, "com.tendhearth.cc-motion-qa-20261029", "/Users/homebot", "Home’s Mac mini"),
    ] { assert!(validate(debug, identifier, home, computer).is_err()); }
}

#[test]
fn production_release_and_other_machines_are_rejected() {
    for (debug, identifier, home, computer) in [
        (false, "com.tendhearth.cc-motion-qa-20261029", "/Users/home", "Home’s Mac mini"),
        (true, "com.tendhearth.wechat-cc", "/Users/home", "Home’s Mac mini"),
        (true, "com.tendhearth.cc-motion-qa-20261029", "/Users/nategu_mac_company", "Home’s Mac mini"),
        (true, "com.tendhearth.cc-motion-qa-20261029", "/Users/home", "MacBook Pro"),
    ] { assert!(validate(debug, identifier, home, computer).is_err()); }
}

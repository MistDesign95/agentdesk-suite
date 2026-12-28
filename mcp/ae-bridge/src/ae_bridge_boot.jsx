$.global.AEB_HOME = (new File($.fileName)).parent.parent.fsName.replace(/\\/g, "/");

try {
    $.evalFile(new File($.global.AEB_HOME + "/src/ae_bridge.jsx"));
    $.global.AEB_BOOT_OK = ($.global.AEB_TIMER_ID !== null &&
                            $.global.AEB_TIMER_ID !== undefined);
    $.global.AEB_BOOT_MSG = "timerId=" + $.global.AEB_TIMER_ID +
                            " ver=" + AEB_VER +
                            " session=" + aebSession();
} catch (e) {
    $.global.AEB_BOOT_OK = false;
    $.global.AEB_BOOT_MSG = "BOOT FAILED: " + String(e);
}

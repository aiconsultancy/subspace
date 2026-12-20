"""Read unit properties from systemctl show without depending on fleet policy."""


def show_blocks(output, *, partial=False):
    """The blocks systemctl show returned, by Id. After a timeout, do not use a block cut mid-line."""
    if partial and not output.endswith("\n"):
        output = output.rpartition("\n\n")[0]
    result = {}
    for block in output.split("\n\n"):
        values = dict(line.split("=", 1) for line in block.splitlines() if "=" in line)
        if values.get("Id"):
            result[values["Id"]] = values
    return result


def main_exit(props):
    """The main process's normal exit status, or None without a numeric CLD_EXITED sample."""
    status = props.get("ExecMainStatus", "")
    if props.get("ExecMainCode") == "1" and len(status) <= 3 and status.isascii() and status.isdecimal():
        code = int(status)
        if code <= 255:
            return code
    return None

"""Read unit properties from systemctl show without depending on fleet policy."""


def show_blocks(output, *, partial=False):
    """The blocks systemctl show returned, by Id. After a timeout, require a block separator."""
    if partial:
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


def queued_job(props):
    """The ID systemd queued, or None for a missing, empty or zero Job property."""
    job = props.get("Job")
    return job if job and job != "0" else None


def absent(props):
    """An exact unit record proves absence only if it also proves there is no queued job."""
    return (props.get("LoadState") == "not-found" and props.get("ActiveState") == "inactive"
            and "Job" in props and queued_job(props) is None)

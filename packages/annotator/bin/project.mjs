export function matchesProject(record, project) {
    return (
        project === undefined ||
        (record.native?.project ?? record.project ?? record.metadata?.project) === project
    );
}

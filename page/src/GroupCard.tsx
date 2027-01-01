import { Badge, Button, Caption1, Card, Field, Input, makeStyles, Text, tokens } from '@fluentui/react-components';
import type { ConfigurationOptions, SourceGroup } from '../../src/configuration/types.ts';
import { AddSourceDialog } from './AddSourceDialog.tsx';
import { addEntry, describeGroup, descriptionProblem, removeEntry, removeGroup, rowsOf, setRule } from './model.ts';
import { RuleSection } from './RuleSection.tsx';

const useStyles = makeStyles({
    card: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS },
    head: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: tokens.spacingHorizontalM },
    name: { fontFamily: tokens.fontFamilyMonospace, fontWeight: tokens.fontWeightSemibold },
    rows: { listStyleType: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column' },
    row: {
        display: 'flex',
        alignItems: 'center',
        gap: tokens.spacingHorizontalS,
        padding: `${tokens.spacingVerticalXS} 0`,
        borderBottom: `1px solid ${tokens.colorNeutralStroke3}`,
    },
    label: { flexGrow: 1, display: 'flex', flexDirection: 'column', minWidth: 0, overflowWrap: 'anywhere' },
});

/** One group: its name, its description, the sources it names, each of which can be taken out again, and its rule. */
export function GroupCard({
    group,
    groups,
    options,
    onChange,
}: {
    group: SourceGroup;
    groups: SourceGroup[];
    options: ConfigurationOptions;
    onChange: (groups: SourceGroup[]) => void;
}) {
    const styles = useStyles();
    const rows = rowsOf(group, options);
    return (
        <Card className={styles.card} id={`group-${group.name}`}>
            <div className={styles.head}>
                <Text className={styles.name}>{group.name}</Text>
                <Button
                    appearance="subtle"
                    data-action="remove-group"
                    onClick={() => onChange(removeGroup(groups, group.name))}
                >
                    Remove group
                </Button>
            </div>
            <Field label="Description" validationMessage={descriptionProblem(group.description)}>
                <Input
                    data-field="description"
                    value={group.description}
                    onChange={(_, data) => onChange(describeGroup(groups, group.name, data.value))}
                />
            </Field>
            {rows.length === 0 && !group.all && <Caption1>No sources yet.</Caption1>}
            <ul className={styles.rows}>
                {rows.map((row) => (
                    <li key={row.key} className={styles.row} data-entry={row.key} data-missing={row.missing}>
                        <span className={styles.label}>
                            <Text>{row.label}</Text>
                            <Caption1>{row.detail}</Caption1>
                        </span>
                        {row.missing && (
                            <Badge appearance="tint" color="warning">
                                no longer exists
                            </Badge>
                        )}
                        <Button
                            appearance="subtle"
                            size="small"
                            data-action="remove-entry"
                            onClick={() => onChange(removeEntry(groups, group.name, row.source, row.member))}
                        >
                            Remove
                        </Button>
                    </li>
                ))}
            </ul>
            <RuleSection
                group={group}
                options={options}
                onChange={(rule) => onChange(setRule(groups, group.name, rule))}
            />
            <div>
                <AddSourceDialog
                    group={group}
                    options={options}
                    onAdd={(entry) => onChange(addEntry(groups, group.name, entry))}
                />
            </div>
        </Card>
    );
}

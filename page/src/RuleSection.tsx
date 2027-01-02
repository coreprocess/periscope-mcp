import {
    Badge,
    Button,
    Caption1,
    Dropdown,
    Field,
    makeStyles,
    Option,
    Radio,
    RadioGroup,
    Switch,
    Text,
    tokens,
} from '@fluentui/react-components';
import type { ConfigurationOptions, GroupRule, SourceGroup } from '../../src/configuration/types.ts';
import { labelsFor, type RuleKind, ruleChoiceOf, ruleKindOf, ruleProblem, ruleRowsOf, ruleWith } from './model.ts';

const useStyles = makeStyles({
    section: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalS },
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

const KINDS: Record<RuleKind, string> = {
    every: 'Every source',
    only: 'Only sources of these types or with these labels',
    but: 'Every source but the ones of these types or with these labels',
};

const isKind = (value: string): value is RuleKind => value in KINDS;

/**
 * The rule of a group: whether it takes sources by itself, of which types and with which labels, and which single
 * sources it leaves out.
 * It shows what the rule takes now; what is added to the server later joins without anybody coming back here.
 */
export function RuleSection({
    group,
    options,
    onChange,
}: {
    group: SourceGroup;
    options: ConfigurationOptions;
    onChange: (rule: GroupRule | undefined) => void;
}) {
    const styles = useStyles();
    const rule = group.all;
    const rows = ruleRowsOf(group, options);
    const kind = rule ? ruleKindOf(rule) : 'every';
    const choice = rule ? ruleChoiceOf(rule) : { types: [], labels: [] };
    const labels = rule ? labelsFor(rule, options) : [];
    return (
        <div className={styles.section} data-rule={rule ? kind : 'none'}>
            <Switch
                data-action="toggle-rule"
                checked={rule !== undefined}
                label="Take sources by a rule, with the ones that are added later"
                onChange={(_, data) => onChange(data.checked ? { except: [] } : undefined)}
            />
            {rule && (
                <>
                    <Field
                        label="Which sources"
                        hint="A source that finds its members itself is taken as a whole: its own settings decide what a query may reach. A source the group names above stays as it is named there."
                    >
                        <RadioGroup
                            value={kind}
                            onChange={(_, data) => isKind(data.value) && onChange(ruleWith(rule, data.value, choice))}
                        >
                            {Object.entries(KINDS).map(([value, label]) => (
                                <Radio key={value} value={value} label={label} data-rule-kind={value} />
                            ))}
                        </RadioGroup>
                    </Field>
                    {kind !== 'every' && (
                        <Field label="Types" validationMessage={ruleProblem(rule, labels.length > 0)}>
                            <Dropdown
                                data-field="rule-types"
                                multiselect
                                placeholder="Choose types"
                                value={choice.types.join(', ')}
                                selectedOptions={choice.types}
                                onOptionSelect={(_, data) =>
                                    onChange(ruleWith(rule, kind, { ...choice, types: data.selectedOptions }))
                                }
                            >
                                {[...new Set([...options.types, ...choice.types])].map((type) => (
                                    <Option key={type} value={type}>
                                        {type}
                                    </Option>
                                ))}
                            </Dropdown>
                        </Field>
                    )}
                    {kind !== 'every' && labels.length > 0 && (
                        <Field
                            label="Labels"
                            hint="What the server's settings say a source is (LABELS), whatever its type."
                        >
                            <Dropdown
                                data-field="rule-labels"
                                multiselect
                                placeholder="Choose labels"
                                value={choice.labels.join(', ')}
                                selectedOptions={choice.labels}
                                onOptionSelect={(_, data) =>
                                    onChange(ruleWith(rule, kind, { ...choice, labels: data.selectedOptions }))
                                }
                            >
                                {labels.map((label) => (
                                    <Option key={label} value={label}>
                                        {label}
                                    </Option>
                                ))}
                            </Dropdown>
                        </Field>
                    )}
                    {rows.taken.length === 0 && <Caption1>The rule takes no source now.</Caption1>}
                    <ul className={styles.rows}>
                        {rows.taken.map((row) => (
                            <li key={row.source} className={styles.row} data-ruled={row.source}>
                                <span className={styles.label}>
                                    <Text>{row.source}</Text>
                                    <Caption1>{row.detail}, by the rule</Caption1>
                                </span>
                                <Button
                                    appearance="subtle"
                                    size="small"
                                    data-action="leave-out"
                                    onClick={() => onChange({ ...rule, except: [...rule.except, row.source] })}
                                >
                                    Leave out
                                </Button>
                            </li>
                        ))}
                        {rows.leftOut.map((row) => (
                            <li key={row.source} className={styles.row} data-left-out={row.source}>
                                <span className={styles.label}>
                                    <Text>{row.source}</Text>
                                </span>
                                <Badge appearance="tint" color={row.missing ? 'warning' : 'informative'}>
                                    {row.missing ? 'left out, no longer exists' : 'left out'}
                                </Badge>
                                <Button
                                    appearance="subtle"
                                    size="small"
                                    data-action="take-again"
                                    onClick={() =>
                                        onChange({ ...rule, except: rule.except.filter((name) => name !== row.source) })
                                    }
                                >
                                    {row.missing ? 'Forget' : 'Take again'}
                                </Button>
                            </li>
                        ))}
                    </ul>
                </>
            )}
        </div>
    );
}

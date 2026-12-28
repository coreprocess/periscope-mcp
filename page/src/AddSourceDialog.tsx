import {
    Button,
    Caption1,
    Combobox,
    Dialog,
    DialogActions,
    DialogBody,
    DialogContent,
    DialogSurface,
    DialogTitle,
    DialogTrigger,
    Dropdown,
    Field,
    makeStyles,
    Option,
    Radio,
    RadioGroup,
    tokens,
} from '@fluentui/react-components';
import { useState } from 'react';
import type { ConfigurationOptions, GroupEntry, SourceGroup } from '../../src/configuration/types.ts';
import { addableTo } from './model.ts';

const useStyles = makeStyles({
    content: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalM },
    chosen: { margin: 0, paddingLeft: tokens.spacingHorizontalL },
});

/** How many members the list offers at once; a search narrows it. */
const SHOWN_MEMBERS = 100;

/**
 * Asks which source joins a group: a fixed source as it is, a discovering source as a whole or with single members
 * from a list that can be searched.
 */
export function AddSourceDialog({
    group,
    options,
    onAdd,
}: {
    group: SourceGroup;
    options: ConfigurationOptions;
    onAdd: (entry: GroupEntry) => void;
}) {
    const styles = useStyles();
    const [open, setOpen] = useState(false);
    const [sourceName, setSourceName] = useState('');
    const [whole, setWhole] = useState(true);
    const [chosen, setChosen] = useState<string[]>([]);
    const [search, setSearch] = useState('');

    const addable = addableTo(group, options);
    const selected = addable.find(({ source }) => source.name === sourceName);
    const matching = (selected?.members ?? []).filter((member) =>
        member.name.toLowerCase().includes(search.trim().toLowerCase())
    );
    const nameOf = (id: string): string => selected?.members.find((member) => member.id === id)?.name ?? id;
    const single = selected?.source.discovers === true && !whole;
    const complete = selected !== undefined && (!single || chosen.length > 0);

    const add = (): void => {
        if (!selected) return;
        const members = selected.source.discovers ? { members: whole ? ('all' as const) : chosen } : {};
        onAdd({ source: selected.source.name, ...members });
        setOpen(false);
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(_, data) => {
                setOpen(data.open);
                setSourceName('');
                setWhole(true);
                setChosen([]);
                setSearch('');
            }}
        >
            <DialogTrigger disableButtonEnhancement>
                <Button data-action="add-source" disabled={addable.length === 0}>
                    Add source
                </Button>
            </DialogTrigger>
            <DialogSurface>
                <DialogBody>
                    <DialogTitle>Add a source to {group.name}</DialogTitle>
                    <DialogContent className={styles.content}>
                        <Field label="Source" hint={selected?.source.description}>
                            <Dropdown
                                id="source"
                                placeholder="Choose a source"
                                value={sourceName}
                                selectedOptions={sourceName ? [sourceName] : []}
                                onOptionSelect={(_, data) => {
                                    setSourceName(data.optionValue ?? '');
                                    setWhole(true);
                                    setChosen([]);
                                    setSearch('');
                                }}
                            >
                                {addable.map(({ source }) => (
                                    <Option key={source.name} value={source.name} text={source.name}>
                                        {source.name} ({source.type})
                                    </Option>
                                ))}
                            </Dropdown>
                        </Field>
                        {selected?.source.discovers && (
                            <Field
                                label="What of it"
                                hint="With the whole source, its own settings decide what a query may reach: where the source allows cross-resource queries (ALLOW_CROSS_RESOURCE), a query reaches workspaces and other places outside this group, too. With single members, a query stays within the group."
                            >
                                <RadioGroup
                                    value={whole ? 'all' : 'members'}
                                    onChange={(_, data) => setWhole(data.value === 'all')}
                                >
                                    <Radio
                                        id="whole"
                                        value="all"
                                        label="The whole source: all its members, also those it finds later"
                                    />
                                    <Radio
                                        id="single"
                                        value="members"
                                        label="Single members"
                                        disabled={selected.members.length === 0}
                                    />
                                </RadioGroup>
                            </Field>
                        )}
                        {selected?.source.error && (
                            <Caption1 id="members-error">
                                Its members cannot be listed now: {selected.source.error}
                            </Caption1>
                        )}
                        {single && (
                            <Field
                                label="Members"
                                hint={
                                    selected.source.truncated
                                        ? 'The source has more members than this list shows. One that is not shown cannot be picked here; it joins with the whole source.'
                                        : matching.length > SHOWN_MEMBERS
                                          ? `The first ${SHOWN_MEMBERS} of ${matching.length}; type to narrow the list.`
                                          : undefined
                                }
                            >
                                <Combobox
                                    id="members"
                                    multiselect
                                    placeholder="Search members"
                                    value={search}
                                    selectedOptions={chosen}
                                    onChange={(event) => setSearch(event.target.value)}
                                    onOptionSelect={(_, data) => {
                                        setChosen(data.selectedOptions);
                                        setSearch('');
                                    }}
                                >
                                    {matching.slice(0, SHOWN_MEMBERS).map((member) => (
                                        <Option key={member.id} value={member.id} text={member.name}>
                                            {member.name}
                                        </Option>
                                    ))}
                                </Combobox>
                            </Field>
                        )}
                        {single && chosen.length > 0 && (
                            <ul className={styles.chosen} id="chosen-members">
                                {chosen.map((id) => (
                                    <li key={id}>{nameOf(id)}</li>
                                ))}
                            </ul>
                        )}
                    </DialogContent>
                    <DialogActions>
                        <DialogTrigger disableButtonEnhancement>
                            <Button>Cancel</Button>
                        </DialogTrigger>
                        <Button id="confirm-source" appearance="primary" disabled={!complete} onClick={add}>
                            Add
                        </Button>
                    </DialogActions>
                </DialogBody>
            </DialogSurface>
        </Dialog>
    );
}

import {
    Button,
    Caption1,
    FluentProvider,
    MessageBar,
    MessageBarBody,
    MessageBarTitle,
    makeStyles,
    Subtitle1,
    Text,
    tokens,
    webDarkTheme,
    webLightTheme,
} from '@fluentui/react-components';
import { useApp } from '@modelcontextprotocol/ext-apps/react';
import { useEffect, useState } from 'react';
import { CONFIGURATION_TOOLS } from '../../src/configuration/names.ts';
import type { ConfigurationOptions, SourceGroup } from '../../src/configuration/types.ts';
import { AddGroupDialog } from './AddGroupDialog.tsx';
import { GroupCard } from './GroupCard.tsx';
import { addGroup, configurationOf, readAccepted, readOptions, textOf } from './model.ts';

/**
 * The configuration page of Periscope, an MCP App: a person forms groups of sources, and each group becomes one
 * tool. The page talks only to its host. It gets what can be chosen as the result of `get_configuration_options`,
 * which the host called to open it, and hands a configuration over by calling `validate_configuration` when the
 * person saves. It keeps nothing in the browser and loads nothing.
 */

const useStyles = makeStyles({
    page: {
        display: 'flex',
        flexDirection: 'column',
        gap: tokens.spacingVerticalM,
        padding: tokens.spacingHorizontalL,
        minHeight: '320px',
    },
    intro: { display: 'flex', flexDirection: 'column', gap: tokens.spacingVerticalXS },
    actions: { display: 'flex', gap: tokens.spacingHorizontalS, alignItems: 'center' },
    // a fieldset only to switch everything in it off at once; it looks like the page around it
    editing: {
        display: 'flex',
        flexDirection: 'column',
        gap: tokens.spacingVerticalM,
        border: 'none',
        margin: 0,
        padding: 0,
        minWidth: 0,
    },
    list: { whiteSpace: 'pre-wrap', margin: 0 },
});

type Outcome = { kind: 'saved'; summary: string } | { kind: 'refused'; text: string };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function Page() {
    const styles = useStyles();
    const [options, setOptions] = useState<ConfigurationOptions>();
    const [failure, setFailure] = useState('');
    const [groups, setGroups] = useState<SourceGroup[]>([]);
    const [dark, setDark] = useState(false);
    const [saving, setSaving] = useState(false);
    const [outcome, setOutcome] = useState<Outcome>();

    const { app, isConnected, error } = useApp({
        appInfo: { name: 'periscope-configuration', version: '1.0.0' },
        capabilities: {},
        onAppCreated: (created) => {
            created.addEventListener('toolresult', (result) => {
                const read = result.isError ? undefined : readOptions(result.structuredContent);
                if (!read) {
                    setFailure(textOf(result.content) || 'The server did not say what can be configured.');
                    return;
                }
                setOptions(read);
                setGroups(read.stored.state === 'readable' ? read.stored.configuration.groups : []);
            });
            created.addEventListener('hostcontextchanged', (changed) => {
                if (changed.theme) setDark(changed.theme === 'dark');
            });
        },
    });

    useEffect(() => {
        if (app && isConnected) setDark(app.getHostContext()?.theme === 'dark');
    }, [app, isConnected]);

    const change = (changed: SourceGroup[]): void => {
        // while a save is on its way the groups stay as they were handed over: its answer replaces them
        if (saving) return;
        setGroups(changed);
        setOutcome(undefined);
    };

    const save = async (): Promise<void> => {
        if (!app) return;
        setSaving(true);
        setOutcome(undefined);
        try {
            const result = await app.callServerTool({
                name: CONFIGURATION_TOOLS.validate,
                arguments: { configuration: configurationOf(groups) },
            });
            const accepted = result.isError ? undefined : readAccepted(result.structuredContent);
            if (!accepted) {
                setOutcome({ kind: 'refused', text: textOf(result.content) || 'The server did not accept it.' });
                return;
            }
            setGroups(accepted.configuration.groups);
            setOutcome({ kind: 'saved', summary: accepted.summary });
        } catch (caught) {
            // the host could not keep it: too large, changed by someone else, or the server is no longer allowed
            setOutcome({ kind: 'refused', text: messageOf(caught) });
        } finally {
            setSaving(false);
        }
    };

    const status = error ? `No connection to the host: ${error.message}` : failure;
    const stored = options?.stored;
    const missing = stored?.state === 'readable' ? stored.missing.length : 0;

    return (
        <FluentProvider theme={dark ? webDarkTheme : webLightTheme}>
            <main className={styles.page}>
                <div className={styles.intro}>
                    <Subtitle1 as="h1">Source groups</Subtitle1>
                    <Text>
                        Each group becomes one tool, named as the group. It offers the sources you put into it, and the
                        ones it takes by a rule: every source of the server, or of some types, with the ones that are
                        added later. A source that finds its members itself joins a group as a whole, with the members
                        it finds later, or with single members.
                    </Text>
                    <Caption1>
                        Groups choose among the sources this connection may use. They are no access control: what a
                        caller may reach at most is decided by the roles of the sources.
                    </Caption1>
                </div>

                {status && (
                    <MessageBar intent="error" id="status">
                        <MessageBarBody>{status}</MessageBarBody>
                    </MessageBar>
                )}
                {!options && !status && <Text id="waiting">Waiting for the host…</Text>}

                {stored?.state === 'unreadable' && (
                    <MessageBar intent="warning" id="unreadable">
                        <MessageBarBody>
                            <MessageBarTitle>The stored configuration cannot be read.</MessageBarTitle>
                            <pre className={styles.list}>{stored.problems.join('\n')}</pre>
                            Form the groups anew; saving replaces what is stored.
                        </MessageBarBody>
                    </MessageBar>
                )}
                {missing > 0 && (
                    <MessageBar intent="warning" id="missing">
                        <MessageBarBody>
                            {missing === 1 ? 'One entry names' : `${missing} entries name`} something that can no longer
                            be chosen. It is marked below and left out when the configuration is applied.
                        </MessageBarBody>
                    </MessageBar>
                )}

                {options && (
                    <fieldset className={styles.editing} id="editing" disabled={saving} aria-busy={saving}>
                        {groups.length === 0 && <Text id="no-groups">There are no groups yet.</Text>}
                        {groups.map((group) => (
                            <GroupCard
                                key={group.name}
                                group={group}
                                groups={groups}
                                options={options}
                                onChange={change}
                            />
                        ))}
                        <div className={styles.actions}>
                            <AddGroupDialog
                                groups={groups}
                                onAdd={(name, description) => change(addGroup(groups, name, description))}
                            />
                            <Button id="save" appearance="primary" disabled={!isConnected || saving} onClick={save}>
                                {saving ? 'Saving…' : 'Save'}
                            </Button>
                        </div>
                    </fieldset>
                )}

                {outcome?.kind === 'saved' && (
                    <MessageBar intent="success" id="saved">
                        <MessageBarBody>Saved: {outcome.summary}</MessageBarBody>
                    </MessageBar>
                )}
                {outcome?.kind === 'refused' && (
                    <MessageBar intent="error" id="refused">
                        <MessageBarBody>
                            <MessageBarTitle>Not saved.</MessageBarTitle>
                            <pre className={styles.list}>{outcome.text}</pre>
                        </MessageBarBody>
                    </MessageBar>
                )}
            </main>
        </FluentProvider>
    );
}

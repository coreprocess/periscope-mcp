import {
    Button,
    Dialog,
    DialogActions,
    DialogBody,
    DialogContent,
    DialogSurface,
    DialogTitle,
    DialogTrigger,
    Field,
    Input,
} from '@fluentui/react-components';
import { useState } from 'react';
import type { SourceGroup } from '../../src/configuration/types.ts';
import { descriptionProblem, groupNameProblem } from './model.ts';

/** Asks for the name and the description of a new group. Buttons only: a form is never submitted in this frame. */
export function AddGroupDialog({
    groups,
    onAdd,
}: {
    groups: SourceGroup[];
    onAdd: (name: string, description: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const [name, setName] = useState('');
    const [description, setDescription] = useState('');

    const nameProblem = name === '' ? undefined : groupNameProblem(name, groups);
    const tooLong = descriptionProblem(description);
    const add = (): void => {
        onAdd(name, description);
        setOpen(false);
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(_, data) => {
                setOpen(data.open);
                setName('');
                setDescription('');
            }}
        >
            <DialogTrigger disableButtonEnhancement>
                <Button id="add-group">Add group</Button>
            </DialogTrigger>
            <DialogSurface>
                <DialogBody>
                    <DialogTitle>Add a group</DialogTitle>
                    <DialogContent>
                        <Field
                            label="Name"
                            hint="The name of the tool, for example operations-logs."
                            validationMessage={nameProblem}
                        >
                            <Input id="new-group-name" value={name} onChange={(_, data) => setName(data.value)} />
                        </Field>
                        <Field
                            label="Description"
                            hint="What an agent reads about the group before it uses the tool."
                            validationMessage={tooLong}
                        >
                            <Input
                                id="new-group-description"
                                value={description}
                                onChange={(_, data) => setDescription(data.value)}
                            />
                        </Field>
                    </DialogContent>
                    <DialogActions>
                        <DialogTrigger disableButtonEnhancement>
                            <Button>Cancel</Button>
                        </DialogTrigger>
                        <Button
                            id="confirm-group"
                            appearance="primary"
                            disabled={name === '' || nameProblem !== undefined || tooLong !== undefined}
                            onClick={add}
                        >
                            Add
                        </Button>
                    </DialogActions>
                </DialogBody>
            </DialogSurface>
        </Dialog>
    );
}

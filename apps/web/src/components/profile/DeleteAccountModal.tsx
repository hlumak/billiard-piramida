import { useId, useState } from 'react';
import { Button, FieldError, Input, Label, Modal, TextField } from '@heroui/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../lib/api';
import { authApi, dropSessionData } from '../../lib/auth';
import { m } from '../../paraglide/messages.js';

/** Where a refusal is said: a wrong password on its field, the rest under it too. */
function deleteErrorText(error: Error | null): string | null {
  if (error === null) return null;
  if (error instanceof ApiError) {
    if (error.code === 'wrong_password') return m.auth_err_wrong_password();
    if (error.status === 429) return m.err_rate_limited();
  }
  return m.err_generic();
}

/**
 * "Delete account", behind the password asked once more: the session lasts a
 * month, and a phone left unlocked should not be enough to erase an account.
 * `phone` is the account's number, there for the password manager to match
 * the saved password to.
 */
export function DeleteAccountModal({ phone, onDeleted }: { phone: string; onDeleted: () => void }) {
  const queryClient = useQueryClient();
  const formId = useId();
  const [isOpen, setOpen] = useState(false);
  const [password, setPassword] = useState('');

  const remove = useMutation({
    mutationFn: () => authApi.deleteAccount(password),
    onSuccess: () => {
      // The server has cleared the session cookies along with the account
      dropSessionData(queryClient);
      setOpen(false);
      onDeleted();
    }
  });
  const errorText = deleteErrorText(remove.error);

  return (
    <Modal isOpen={isOpen} onOpenChange={setOpen}>
      <Button
        variant="ghost"
        className="min-h-11 self-center px-4 text-sm font-medium text-grey-cool hover:text-danger-soft-foreground"
        // Opened afresh: neither the password nor the refusal of an earlier try
        onPress={() => {
          setPassword('');
          remove.reset();
          setOpen(true);
        }}
      >
        {m.profile_delete_account()}
      </Button>
      <Modal.Backdrop>
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-100">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading>{m.profile_delete_title()}</Modal.Heading>
            </Modal.Header>
            <Modal.Body>
              <p>{m.profile_delete_text()}</p>
              <form
                id={formId}
                className="mt-4"
                onSubmit={event => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!remove.isPending) remove.mutate();
                }}
              >
                {/* Not shown: tells the password manager whose password this is */}
                <input
                  type="text"
                  name="username"
                  autoComplete="username"
                  value={phone}
                  readOnly
                  hidden
                />
                <TextField
                  name="password"
                  type="password"
                  value={password}
                  onChange={value => {
                    setPassword(value);
                    remove.reset();
                  }}
                  isRequired
                  isInvalid={errorText !== null}
                  autoFocus
                >
                  <Label>{m.auth_password()}</Label>
                  <Input autoComplete="current-password" />
                  {errorText !== null ? (
                    <FieldError>{errorText}</FieldError>
                  ) : (
                    <p className="text-xs text-grey-cool">{m.profile_delete_password_hint()}</p>
                  )}
                </TextField>
              </form>
            </Modal.Body>
            <Modal.Footer>
              <Button variant="ghost" slot="close">
                {m.profile_delete_keep()}
              </Button>
              <Button type="submit" form={formId} variant="danger" isPending={remove.isPending}>
                {m.profile_delete_account()}
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

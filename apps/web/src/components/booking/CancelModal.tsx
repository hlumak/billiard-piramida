import { useState } from 'react';
import { Button, Modal } from '@heroui/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { BookingDto } from '@repo/shared';
import { api } from '../../lib/api';
import { bookingQuery, storeChangedBooking } from '../../lib/queries';
import { m } from '../../paraglide/messages.js';
import { isStaleBookingError, mutationErrorText } from './phase';

export function CancelModal({ booking }: { booking: BookingDto }) {
  const queryClient = useQueryClient();
  const [isOpen, setOpen] = useState(false);

  const cancel = useMutation({
    mutationFn: () => api.cancelBooking(booking.id),
    onSuccess: updated => {
      storeChangedBooking(queryClient, updated);
      setOpen(false);
    },
    // The booking moved on (finished, cancelled elsewhere): show its real state
    onError: error => {
      if (isStaleBookingError(error)) {
        void queryClient.invalidateQueries({ queryKey: bookingQuery(booking.id).queryKey });
      }
    }
  });

  return (
    <Modal isOpen={isOpen} onOpenChange={setOpen}>
      <Button
        variant="danger-soft"
        aria-label={m.cancel_booking()}
        className="h-12.5 w-full rounded-[14px] px-4 bg-[rgb(255_120_100/0.14)] text-[15px] font-semibold text-danger-soft-foreground hover:bg-[rgb(255_120_100/0.22)]"
        // Opened afresh: the refusal from an earlier try is not this one's
        onPress={() => {
          cancel.reset();
          setOpen(true);
        }}
      >
        {m.cancel_short()}
      </Button>
      <Modal.Backdrop>
        <Modal.Container>
          <Modal.Dialog className="sm:max-w-90">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading>{m.cancel_confirm_title()}</Modal.Heading>
            </Modal.Header>
            <Modal.Body>
              <p>{m.cancel_confirm_text()}</p>
              {cancel.error ? (
                <p className="mt-2 text-sm text-danger-soft-foreground">
                  {mutationErrorText(cancel.error)}
                </p>
              ) : null}
            </Modal.Body>
            <Modal.Footer>
              <Button variant="ghost" slot="close">
                {m.keep_booking()}
              </Button>
              <Button variant="danger" isPending={cancel.isPending} onPress={() => cancel.mutate()}>
                {m.confirm_cancel()}
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}

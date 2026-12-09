import { useState } from 'react';
import { Button, Modal, Spinner } from '@heroui/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { formatPln, type BookingDto } from '@repo/shared';
import { ApiError, api } from '../../lib/api';
import { intlTag } from '../../lib/format';
import { bookingQuery, menuQuery, storeChangedBooking } from '../../lib/queries';
import { m } from '../../paraglide/messages.js';
import { getLocale } from '../../paraglide/runtime.js';
import { MenuPicker } from '../MenuPicker';
import { QueryError } from '../QueryError';
import { isStaleBookingError, mutationErrorText } from './phase';

export function AddFoodModal({ booking }: { booking: BookingDto }) {
  const queryClient = useQueryClient();
  const [isOpen, setOpen] = useState(false);
  const [quantities, setQuantities] = useState<Record<number, number>>({});
  const { data: menu, isError, error: menuError, refetch } = useQuery(menuQuery(getLocale()));

  const total =
    menu?.reduce((sum, item) => sum + (quantities[item.id] ?? 0) * item.priceGrosz, 0) ?? 0;

  const addItems = useMutation({
    mutationFn: () => {
      // Only what the menu still offers: a dish staff took off after it was
      // picked is gone from the picker, so it could not be removed by hand,
      // yet it was still sent — and every attempt was refused for it
      const offered = new Set(menu?.map(item => item.id));
      return api.addItems(
        booking.id,
        Object.entries(quantities)
          .map(([foodItemId, quantity]) => ({ foodItemId: Number(foodItemId), quantity }))
          .filter(line => offered.has(line.foodItemId))
      );
    },
    onSuccess: updated => {
      storeChangedBooking(queryClient, updated);
      setQuantities({});
      setOpen(false);
    },
    // The booking moved on (finished, cancelled elsewhere): show its real state
    onError: error => {
      if (isStaleBookingError(error)) {
        void queryClient.invalidateQueries({ queryKey: bookingQuery(booking.id).queryKey });
      }
      // The menu changed under the picker: load what is on it now
      if (error instanceof ApiError && error.code === 'unknown_food_item') {
        void queryClient.invalidateQueries({ queryKey: menuQuery(getLocale()).queryKey });
      }
    }
  });

  return (
    <Modal isOpen={isOpen} onOpenChange={setOpen}>
      <Button
        variant="outline"
        className="btn-outline h-12.5 w-full px-4 text-[15px]"
        // Opened afresh: the refusal from an earlier try is not this one's
        onPress={() => {
          addItems.reset();
          setOpen(true);
        }}
      >
        {m.add_food()}
      </Button>
      <Modal.Backdrop>
        <Modal.Container scroll="inside">
          <Modal.Dialog className="sm:max-w-md">
            <Modal.CloseTrigger />
            <Modal.Header>
              <Modal.Heading>{m.add_food()}</Modal.Heading>
            </Modal.Header>
            <Modal.Body>
              {isError ? (
                <QueryError error={menuError} onRetry={() => refetch()} />
              ) : menu ? (
                <MenuPicker
                  items={menu}
                  quantities={quantities}
                  onQuantityChange={(foodItemId, quantity) =>
                    setQuantities(current => {
                      const next = { ...current };
                      if (quantity <= 0) delete next[foodItemId];
                      else next[foodItemId] = quantity;
                      return next;
                    })
                  }
                />
              ) : (
                <div className="flex justify-center py-8">
                  <Spinner aria-label={m.loading()} />
                </div>
              )}
              {addItems.error ? (
                <p className="mt-2 text-sm text-danger-soft-foreground">
                  {mutationErrorText(addItems.error)}
                </p>
              ) : null}
            </Modal.Body>
            <Modal.Footer>
              <Button
                className="btn-gold h-12.5 w-full text-[15px]"
                isDisabled={total === 0}
                isPending={addItems.isPending}
                onPress={() => addItems.mutate()}
              >
                {m.btn_add()} · {formatPln(total, intlTag())}
              </Button>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal>
  );
}
